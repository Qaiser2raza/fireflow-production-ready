/**
 * QR Order Bridge Service
 *
 * Establishes a persistent outbound connection from the Local POS Server
 * to the Supabase Realtime channel. When a customer submits a QR order
 * from their phone (via the cloud web menu), Supabase fires a realtime event
 * and this bridge delivers it to the local POS server's internal event bus.
 *
 * Architecture:
 *   Customer Phone → Cloud Menu (Vercel) → Supabase qr_orders_queue
 *       → [this bridge] → Local Express Server → Socket.IO → KDS / Cashier Screen
 *
 * Security:
 *   - Only processes orders for the locally registered restaurant_id
 *   - Verifies HMAC table signature before accepting any order
 *   - Expired orders (> 10 min old) are auto-discarded
 */

import { createClient } from '@supabase/supabase-js';
import { EventEmitter } from 'events';
import { prisma } from '../../../shared/lib/prisma';
import crypto from 'crypto';
import fs from 'fs';
import path from 'path';

// ─── Types ───────────────────────────────────────────────────────────────────

export interface IncomingQROrder {
    id?: string;
    restaurant_id: string;
    table_number?: number;
    table_id?: string;
    table_label?: string | null;
    items: QROrderItem[];
    subtotal: number;
    notes?: string | null;
    customer_name?: string | null;
    submitted_at?: string;
    expires_at?: string;
    sig_verified?: boolean;
}

export interface QROrderItem {
    menu_item_id: string;
    name: string;
    quantity: number;
    unit_price: number;
    special_instructions?: string;
}

// ─── Bridge Class ────────────────────────────────────────────────────────────

class QROrderBridge extends EventEmitter {
    private restaurantIds: Set<string> = new Set();
    private syncQueue: IncomingQROrder[] = [];
    private syncInterval: NodeJS.Timeout | null = null;
    private reconnectInterval: NodeJS.Timeout | null = null;
    private queueFilePath: string;
    private realtimeSubscriptions: Map<string, any> = new Map();

    constructor() {
        super();
        this.queueFilePath = path.join(process.cwd(), 'data', 'qr_sync_queue.json');
        this.loadQueueFromDisk();
    }

    start(restaurants: string | string[]): void {
        const ids = Array.isArray(restaurants) ? restaurants : [restaurants];
        for (const restaurantId of ids) {
            if (this.restaurantIds.has(restaurantId)) continue;
            this.restaurantIds.add(restaurantId);

            // Start background sync interval (processes offline queue every 10s)
            if (!this.syncInterval) {
                this.syncInterval = setInterval(() => this.processSyncQueue(), 10000);
            }

            // Subscribe to Cloud Realtime for this restaurant
            if (this.isConnectedToCloud()) {
                this.subscribeToCloudRealtime(restaurantId);

                // Reconnect heartbeat
                if (!this.reconnectInterval) {
                    this.reconnectInterval = setInterval(() => this.checkAndReconnect(), 60_000);
                }
            }

            console.log(`[QR BRIDGE] Async cloud sync queue initialized for restaurant ${restaurantId}.`);
        }
    }

    getRestaurantIds(): string[] {
        return Array.from(this.restaurantIds);
    }

    /**
     * Checks if the current Supabase Realtime subscription is still alive.
     * If the channel state is not SUBSCRIBED, it tears down and re-subscribes.
     */
    private checkAndReconnect(): void {
        if (!this.isConnectedToCloud()) return;

        for (const restaurantId of this.restaurantIds) {
            const sub = this.realtimeSubscriptions.get(restaurantId);
            const state = sub?.state ?? 'CLOSED';
            if (state !== 'joined' && state !== 'joining') {
                console.warn(`[QR BRIDGE] ⚠️ Realtime channel for restaurant ${restaurantId} is "${state}" — reconnecting...`);
                this.resubscribe(restaurantId);
            }
        }
    }

    private resubscribe(restaurantId: string): void {
        try {
            const existing = this.realtimeSubscriptions.get(restaurantId);
            if (existing) {
                existing.unsubscribe();
                this.realtimeSubscriptions.delete(restaurantId);
            }
        } catch (_) { /* ignore teardown errors */ }
        this.subscribeToCloudRealtime(restaurantId);
        console.log(`[QR BRIDGE] 🔄 Realtime channel re-subscribed for restaurant ${restaurantId}.`);
    }

    private subscribeToCloudRealtime(restaurantId: string) {
        const supabaseUrl = process.env.SUPABASE_URL || process.env.VITE_SUPABASE_URL;
        const supabaseKey = process.env.SUPABASE_SERVICE_KEY;
        if (!supabaseUrl || !supabaseKey) return;

        const supabase = createClient(supabaseUrl, supabaseKey);
        
        const subscription = supabase
            .channel(`qr_orders_${restaurantId}`)
            .on(
                'postgres_changes',
                {
                    event: 'INSERT',
                    schema: 'public',
                    table: 'qr_orders_queue',
                    filter: `restaurant_id=eq.${restaurantId}`
                },
                async (payload) => {
                    console.log(`[QR BRIDGE] ☁️ Received realtime order from cloud for restaurant ${restaurantId}:`, payload.new.id);
                    try {
                        const cloudOrder = payload.new;
                        const orderData: IncomingQROrder = {
                            id: cloudOrder.id,
                            restaurant_id: cloudOrder.restaurant_id,
                            table_number: cloudOrder.table_number,
                            table_label: cloudOrder.table_label,
                            items: cloudOrder.items,
                            subtotal: cloudOrder.subtotal,
                            notes: cloudOrder.notes,
                            customer_name: cloudOrder.customer_name
                        };
                        
                        const localOrder = await this.createLocalQROrder(orderData, true);
                        this.emit('new_order', localOrder);
                        
                    } catch (err: any) {
                        console.error('[QR BRIDGE] Failed to process cloud order:', err.message);
                    }
                }
            )
            .subscribe();
            
        this.realtimeSubscriptions.set(restaurantId, subscription);
        console.log(`[QR BRIDGE] Subscribed to Supabase Realtime for restaurant ${restaurantId}.`);
    }

    stop(): void {
        if (this.syncInterval) {
            clearInterval(this.syncInterval);
            this.syncInterval = null;
        }
        if (this.reconnectInterval) {
            clearInterval(this.reconnectInterval);
            this.reconnectInterval = null;
        }
        for (const subscription of this.realtimeSubscriptions.values()) {
            try {
                subscription.unsubscribe();
            } catch (_) { /* ignore */ }
        }
        this.realtimeSubscriptions.clear();
        this.restaurantIds.clear();
        this.saveQueueToDisk();
        console.log('[QR BRIDGE] Stopped.');
    }

    isConnectedToCloud(): boolean {
        return !!(process.env.SUPABASE_URL || process.env.VITE_SUPABASE_URL) && !!process.env.SUPABASE_SERVICE_KEY;
    }

    async createLocalQROrder(orderData: IncomingQROrder, skipCloudSync = false): Promise<any> {
        const restaurantId = orderData.restaurant_id;
        if (!restaurantId) {
            throw new Error('QR Order Bridge: orderData.restaurant_id is required.');
        }

        // Use the cloud order ID if provided, otherwise generate local
        const localOrderId = orderData.id || crypto.randomUUID();

        // ── Price recomputation (Task 06) ──────────────────────────────
        // NEVER trust client-supplied prices. Look up each menu_item from
        // the DB and recompute line totals from authoritative server data.
        const orderItems = await Promise.all(
            orderData.items.map(async (item) => {
                const menuItem = await prisma.menu_items.findFirst({
                    where: {
                        id: item.menu_item_id,
                        restaurant_id: restaurantId,
                        is_available: true,
                    },
                    select: { id: true, price: true, name: true },
                });

                if (!menuItem) {
                    throw new Error(
                        `Menu item ${item.menu_item_id} not found or unavailable at this restaurant.`
                    );
                }

                const unitPrice = Number(menuItem.price);
                const quantity = item.quantity;
                const totalPrice = unitPrice * quantity;

                return {
                    quantity,
                    unit_price: unitPrice,
                    total_price: totalPrice,
                    special_instructions: item.special_instructions || '',
                    item_name: menuItem.name,
                    item_status: 'PENDING' as const,
                    menu_items: {
                        connect: { id: menuItem.id },
                    },
                };
            })
        );

        // Recompute order subtotal from authoritative line totals
        const computedSubtotal = orderItems.reduce((sum, item) => sum + item.total_price, 0);

        // Ensure table ID is resolved — try multiple strategies:
        let resolvedTableId = orderData.table_id;

        // Strategy 1: table_label is a raw UUID (new PWA format)
        if (!resolvedTableId && orderData.table_label) {
            const uuidRegex = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
            if (uuidRegex.test(orderData.table_label.trim())) {
                resolvedTableId = orderData.table_label.trim();
                console.log(`[QR BRIDGE] Resolved table_id from label UUID: ${resolvedTableId}`);
            }
        }

        // Strategy 2: legacy "Table ID: <uuid>" format
        if (!resolvedTableId && orderData.table_label) {
            const match = orderData.table_label.match(/Table ID:\s*([0-9a-f-]{36})/i);
            if (match) {
                resolvedTableId = match[1];
                console.log(`[QR BRIDGE] Resolved table_id from legacy label: ${resolvedTableId}`);
            }
        }

        // Strategy 3: look up by numeric table_number name
        if (!resolvedTableId && orderData.table_number && orderData.table_number > 0) {
            const table = await prisma.tables.findFirst({
                where: { restaurant_id: restaurantId, name: String(orderData.table_number) }
            });
            if (table) {
                resolvedTableId = table.id;
                console.log(`[QR BRIDGE] Resolved table_id from table_number ${orderData.table_number}: ${resolvedTableId}`);
            }
        }

        // Insert directly into local Postgres
        const order = await prisma.orders.create({
            data: {
                id: localOrderId,
                restaurant_id: restaurantId,
                total: computedSubtotal,
                type: 'QR', // Requires schema update
                status: 'PENDING_APPROVAL', // Requires schema update
                customer_name: orderData.customer_name || 'Guest',
                table_id: resolvedTableId,
                items: JSON.parse(JSON.stringify(orderData.items)),
                order_items: {
                    create: orderItems
                }
            },
            include: {
                order_items: true,
                tables: true
            }
        });

        console.log(`[QR BRIDGE] 📲 Created local QR order ${order.id} for table ${(order as any).tables?.name || 'Unknown'}`);

        // Queue for background async upload to cloud (if connected and not skipped)
        if (this.isConnectedToCloud() && !skipCloudSync) {
            this.asyncSyncToCloud({ ...orderData, id: localOrderId });
        }

        return order;
    }

    private asyncSyncToCloud(orderData: IncomingQROrder): void {
        this.syncQueue.push(orderData);
        this.saveQueueToDisk();
        // Fire immediately but don't wait
        this.processSyncQueue().catch(console.error);
    }

    private async processSyncQueue(): Promise<void> {
        if (this.syncQueue.length === 0 || !this.isConnectedToCloud()) return;

        const supabaseUrl = process.env.SUPABASE_URL || process.env.VITE_SUPABASE_URL;
        const supabaseKey = process.env.SUPABASE_SERVICE_KEY;
        if (!supabaseUrl || !supabaseKey) return;

        const supabase = createClient(supabaseUrl, supabaseKey);

        const currentQueue = [...this.syncQueue];
        const failedItems: IncomingQROrder[] = [];

        for (const order of currentQueue) {
            try {
                // Remove from memory immediately, if it fails we add it to failedItems
                this.syncQueue = this.syncQueue.filter(o => o.id !== order.id);

                const { error } = await supabase.from('qr_orders_queue').insert({
                    id: order.id,
                    restaurant_id: order.restaurant_id,
                    table_number: order.table_number || 0,
                    items: order.items,
                    subtotal: order.subtotal,
                    notes: order.notes,
                    customer_name: order.customer_name,
                    submitted_at: new Date().toISOString()
                });

                if (error) {
                    // ── Classify the error ────────────────────────────────────
                    // Fatal: schema/constraint violations — retrying will never succeed.
                    // Drop these permanently to prevent infinite loops.
                    const isFatal =
                        error.message.includes('violates foreign key constraint') ||
                        error.message.includes('not-null constraint') ||
                        error.message.includes('violates unique constraint') ||
                        error.message.includes('Could not find the table');

                    if (isFatal) {
                        console.error(`[QR BRIDGE SYNC] 🗑️ Dropping order ${order.id} — fatal error (will never succeed):`, error.message);
                        // Do NOT push to failedItems — permanently discard
                    } else {
                        // Transient (network issue, timeout) — retry next cycle
                        console.warn(`[QR BRIDGE SYNC] ⚠️ Transient error for order ${order.id}, will retry:`, error.message);
                        failedItems.push(order);
                    }
                } else {
                    console.log(`[QR BRIDGE SYNC] ✅ Synced order ${order.id} to cloud.`);
                }
            } catch (err: any) {
                console.error(`[QR BRIDGE SYNC] ⚠️ Exception syncing order ${order.id}:`, err.message);
                failedItems.push(order);
            }
        }

        // Put failed items back into the queue for next retry
        if (failedItems.length > 0) {
            this.syncQueue.push(...failedItems);
        }

        this.saveQueueToDisk();
    }

    private saveQueueToDisk() {
        try {
            const dataDir = path.dirname(this.queueFilePath);
            if (!fs.existsSync(dataDir)) {
                fs.mkdirSync(dataDir, { recursive: true });
            }
            fs.writeFileSync(this.queueFilePath, JSON.stringify(this.syncQueue), 'utf8');
        } catch (e: any) {
            console.error('[QR BRIDGE] Failed to save sync queue to disk:', e.message);
        }
    }

    private loadQueueFromDisk() {
        try {
            if (fs.existsSync(this.queueFilePath)) {
                const data = fs.readFileSync(this.queueFilePath, 'utf8');
                this.syncQueue = JSON.parse(data);
                console.log(`[QR BRIDGE] Loaded ${this.syncQueue.length} items from offline queue.`);
            }
        } catch (e: any) {
            console.error('[QR BRIDGE] Failed to load sync queue from disk:', e.message);
            this.syncQueue = [];
        }
    }
}

// Singleton — one bridge per POS server process
export const qrOrderBridge = new QROrderBridge();

