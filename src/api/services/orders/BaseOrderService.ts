import { orders, Prisma, TaxType } from '@prisma/client';
import { IOrderService, CreateOrderDTO, UpdateOrderDTO } from './IOrderService.js';
import { prisma } from '../../../shared/lib/prisma';
import { AccountingService } from '../AccountingService';

const accounting = new AccountingService();

export abstract class BaseOrderService implements IOrderService {
    
    protected async resolveCustomerId(tx: Prisma.TransactionClient, restaurantId: string, phone?: string, name?: string, providedId?: string): Promise<string | null> {
        if (providedId) return providedId;
        if (!phone) return null;

        // Try to find existing customer by phone within this restaurant
        const existing = await tx.customers.findFirst({
            where: {
                restaurant_id: restaurantId,
                phone: phone
            }
        });

        if (existing) return existing.id;

        // If not found but we have a name, create a new customer record automatically
        if (name) {
            const newCustomer = await tx.customers.create({
                data: {
                    restaurant_id: restaurantId,
                    name: name,
                    phone: phone
                }
            });
            return newCustomer.id;
        }

        return null;
    }

    async createOrder(data: CreateOrderDTO): Promise<orders> {
        return await prisma.$transaction(async (tx) => {
            // Idempotency: a replay of CREATE_ORDER carrying a stable client id
            // returns the existing order verbatim (items + breakdown) instead of
            // creating a duplicate order, duplicate items, or a duplicate
            // ORDER_CREATED outbox event.
            if (data.id) {
                const existing = await tx.orders.findFirst({
                    where: { id: data.id, restaurant_id: data.restaurant_id },
                    include: {
                        order_items: {
                            include: {
                                menu_item_variants: true
                            }
                        },
                        dine_in_orders: true,
                        takeaway_orders: true,
                        delivery_orders: true,
                        reservation_orders: true
                    }
                });
                if (existing) return existing;
            }

            // 1. Create Base Order
            const timestamp = new Date();
            const order_number = data.order_number || `ORD-${timestamp.getHours()}${timestamp.getMinutes()}${timestamp.getSeconds()}-${Math.random().toString(36).substring(2, 5).toUpperCase()}`;

            const customerId = await this.resolveCustomerId(tx, data.restaurant_id, data.customer_phone, data.customer_name, data.customer_id);
            const order = await tx.orders.create({
                data: {
                    restaurants: {
                        connect: { id: data.restaurant_id }
                    },
                    order_number: order_number,
                    type: data.type,
                    status: this.mapStatusToPrisma(data.status),
                    payment_status: 'UNPAID',
                    total: data.total || 0,
                    guest_count: data.guest_count ? Number(data.guest_count) : undefined,
                    customer_name: data.customer_name,
                    customer_phone: data.customer_phone,
                    customers: customerId 
                        ? { connect: { id: customerId } } 
                        : undefined,
                    delivery_address: data.delivery_address,
                    // Standard Prisma connections for relations
                    tables: data.table_id ? { connect: { id: data.table_id } } : undefined,
                    staff_orders_assigned_waiter_idTostaff: (data.waiter_id || data.assigned_waiter_id) ? { connect: { id: data.waiter_id || data.assigned_waiter_id } } : undefined,
                    session_id: data.session_id || undefined,
                    created_at: timestamp,
                    updated_at: timestamp
                }
            });

            // 2. Create Order Items (Common for all)
            const itemsToCreate = data.items || data.order_items || [];
            if (itemsToCreate.length > 0) {
                // Pre-resolve menu item metadata to ensure KDS routing works even if POS payload is partial
                const menuItemIds = [...new Set(itemsToCreate.map((i: any) => i.menu_item_id))];
                const menuItemsMetadata = await tx.menu_items.findMany({
                    where: { id: { in: menuItemIds as string[] } }
                });

                await tx.order_items.createMany({
                    data: itemsToCreate.map((item: any) => {
                        const meta = menuItemsMetadata.find(m => m.id === item.menu_item_id);
                        return {
                            order_id: order.id,
                            menu_item_id: item.menu_item_id,
                            quantity: item.quantity,
                            unit_price: item.unit_price || item.price,
                            total_price: Number(item.total_price || (item.unit_price || item.price) * item.quantity),
                            item_name: item.item_name || item.name || meta?.name || 'Unknown Item',
                            category: item.category || meta?.category || 'General',
                            station: item.station || meta?.station || 'KITCHEN',
                            station_id: item.station_id || meta?.station_id || undefined,
                            item_status: item.item_status || 'DRAFT',
                            variant_id: item.variant_id || undefined,
                            modifications: item.modifications ? JSON.stringify(item.modifications) : undefined
                        };
                    })
                });
            }

            // 3. Delegate to specific implementation
            await this.createExtension(tx, order.id, data);

            // 4. Save explicit breakdown from POS if provided, or auto-calculate
            const breakdown = data.breakdown as any;
            await this.recalculateTotals(tx, order.id, breakdown ? {
                tax: breakdown.tax,
                serviceCharge: breakdown.serviceCharge,
                deliveryFee: breakdown.deliveryFee,
                discount: breakdown.discount,
                tax_enabled: breakdown.tax_enabled,
                service_charge_enabled: breakdown.service_charge_enabled,
                delivery_fee_enabled: breakdown.delivery_fee_enabled,
                tax_type: breakdown.tax_type,
                tax_exempt: breakdown.tax_exempt,
                discount_type: breakdown.discount_type,
                discount_value: breakdown.discount_value,
                discountReason: breakdown.discountReason
            } : undefined);

            // 5. Return full order with items for frontend sync
            const fullOrder = await tx.orders.findUnique({
                where: { id: order.id },
                include: {
                    order_items: {
                        include: {
                            menu_item_variants: true
                        }
                    },
                    dine_in_orders: true,
                    takeaway_orders: true,
                    delivery_orders: true,
                    reservation_orders: true
                }
            }) as orders;

            // 6. Write outbox event for ORDER_CREATED (minimal business payload)
            await tx.outbox.create({
                data: {
                    restaurant_id: data.restaurant_id,
                    event_type: 'ORDER_CREATED',
                    aggregate_type: 'orders',
                    aggregate_id: order.id,
                    payload: {
                        orderId: order.id,
                        orderNumber: order.order_number,
                        restaurantId: data.restaurant_id,
                        tableId: order.table_id,
                        type: order.type,
                        status: order.status,
                        total: order.total,
                        occurredAt: order.created_at.toISOString()
                    }
                }
            });

            return fullOrder;
        }, { timeout: 20000, maxWait: 20000 });
    }

    // Inside BaseOrderService.ts
    async updateOrder(restaurantId: string, id: string, data: UpdateOrderDTO): Promise<orders> {
        try {
            return await prisma.$transaction(async (tx) => {
            // 1. Fetch current state with tenant verification
            const currentOrder = await tx.orders.findUnique({
                where: { id },
                include: { dine_in_orders: true }
            });

            if (!currentOrder) throw new Error('Order not found');
            if (currentOrder.restaurant_id !== restaurantId) {
                throw new Error('Access denied: Order does not belong to this restaurant');
            }

            if ((data as any).refund_transaction_id) {
                throw new Error('Refund state cannot be set through generic order update');
            }

            const isVoidOrCancel = data.status === 'CANCELLED' || data.status === 'VOIDED';
            const hasFireBatches = await tx.fire_batches.count({ where: { order_id: id } }) > 0;
            if (isVoidOrCancel) {
                const isPaid = currentOrder.payment_status === 'PAID';

                if (data.status === 'CANCELLED') {
                    if (currentOrder.status === 'DELIVERED' || currentOrder.status === 'CLOSED') {
                        throw new Error(`Cannot cancel: order is already ${currentOrder.status.toLowerCase()}`);
                    }
                    if (hasFireBatches) {
                        throw new Error('Cannot cancel: order has been sent to kitchen');
                    }
                    if (isPaid) {
                        throw new Error('Cannot cancel: order is already paid');
                    }
                }

                if (data.status === 'VOIDED') {
                    if (!hasFireBatches) {
                        throw new Error('Cannot void: order has not been sent to kitchen');
                    }
                    if (isPaid) {
                        throw new Error('Cannot void: order is already paid');
                    }
                }

                await tx.audit_logs.create({
                    data: {
                        restaurant_id: currentOrder.restaurant_id,
                        action_type: data.status === 'CANCELLED' ? 'ORDER_CANCELLED' : 'ORDER_VOIDED',
                        entity_type: 'ORDER',
                        entity_id: id,
                        staff_id: (data as any).authorized_by || (data as any).manager_id || null,
                        details: {
                            order_number: currentOrder.order_number,
                            previous_status: currentOrder.status,
                            new_status: data.status,
                            has_fire_batches: hasFireBatches,
                            payment_status: currentOrder.payment_status
                        }
                    }
                });
            }

            // 2. Handle Order Type Transition Cleanup
            if (currentOrder.type !== data.type) {
                if (currentOrder.type === 'DINE_IN' && currentOrder.table_id) {
                    await tx.tables.update({
                        where: { id: currentOrder.table_id },
                        data: { status: 'AVAILABLE', active_order_id: null }
                    });
                    await tx.dine_in_orders.deleteMany({ where: { order_id: id } });
                }
                if (currentOrder.type === 'TAKEAWAY') await tx.takeaway_orders.deleteMany({ where: { order_id: id } });
                if (currentOrder.type === 'DELIVERY') await tx.delivery_orders.deleteMany({ where: { order_id: id } });
            }

            // 3. Handle Status Transitions (Cancellation table release)
            if (data.status === 'CANCELLED' || data.status === 'VOIDED') {
                if (currentOrder.table_id) {
                    await tx.tables.update({
                        where: { id: currentOrder.table_id },
                        data: { status: 'AVAILABLE', active_order_id: null }
                    });
                }
            }

            // 4. Handle Table Status when switching TO DINE_IN
            if (data.type === 'DINE_IN' && data.table_id) {
                await tx.tables.update({
                    where: { id: data.table_id },
                    data: { status: 'OCCUPIED', active_order_id: id }
                });
                
                const existingDineIn = await tx.dine_in_orders.findUnique({ where: { order_id: id } });
                if (!existingDineIn) {
                    await tx.dine_in_orders.create({
                        data: { order_id: id, table_id: data.table_id, guest_count: data.guest_count || 1 }
                    });
                }
            }

            const customerId = await this.resolveCustomerId(tx, currentOrder.restaurant_id, data.customer_phone, data.customer_name, data.customer_id);
            
            const orderUpdatePayload: any = {
                type: data.type,
                status: this.mapStatusToPrisma(data.status),
                total: data.total,
                guest_count: data.guest_count,
                customer_name: data.customer_name,
                customer_phone: data.customer_phone,
                delivery_address: data.delivery_address,
                session_id: data.session_id !== undefined ? data.session_id : undefined,
                updated_at: new Date()
            };

            if (data.status === 'VOIDED' && (currentOrder.fbr_sync_status === 'PENDING' || currentOrder.fbr_sync_status === 'FAILED')) {
                orderUpdatePayload.fbr_sync_status = 'VOIDED';
            }

            if (data.status === 'VOIDED') {
                orderUpdatePayload.voided_at = new Date();
                orderUpdatePayload.voided_by = (data as any).authorized_by || (data as any).manager_id || null;
                orderUpdatePayload.void_reason = (data as any).void_reason || null;
                orderUpdatePayload.void_notes = (data as any).void_notes || null;
            }

            if (data.table_id) orderUpdatePayload.tables = { connect: { id: data.table_id } };
            if (customerId) orderUpdatePayload.customers = { connect: { id: customerId } };
            
            const waiterId = data.waiter_id || data.assigned_waiter_id;
            if (waiterId) orderUpdatePayload.staff_orders_assigned_waiter_idTostaff = { connect: { id: waiterId } };
            
            const driverId = data.driver_id || data.assigned_driver_id;
            if (driverId) orderUpdatePayload.staff_orders_assigned_driver_idTostaff = { connect: { id: driverId } };

            await tx.orders.update({
                where: { id },
                data: orderUpdatePayload
            });

            // Reverse any provisional rider liability created at dispatch when a
            // delivery order is cancelled before delivery. Cancellation is only
            // permitted for unpaid orders (guarded above), so this never touches
            // a completed settlement. The reversal is idempotent: if no
            // provisional entry exists it is a no-op, so a second call cannot
            // double-reverse.
            if (data.status === 'CANCELLED' && currentOrder.assigned_driver_id) {
                await accounting.reverseProvisionRiderDebt({
                    restaurantId: currentOrder.restaurant_id,
                    riderId: currentOrder.assigned_driver_id,
                    orderId: id,
                    orderNumber: String(currentOrder.order_number || id.slice(-6)),
                    processedBy: (data as any).authorized_by || (data as any).manager_id || null,
                }, tx);
            }

            if (data.status === 'VOIDED') {
                await tx.outbox.create({
                    data: {
                        restaurant_id: currentOrder.restaurant_id,
                        event_type: 'ORDER_VOIDED',
                        aggregate_type: 'orders',
                        aggregate_id: id,
                        payload: {
                            order_id: id,
                            order_number: currentOrder.order_number,
                            voided_by: orderUpdatePayload.voided_by,
                            void_reason: orderUpdatePayload.void_reason,
                            previous_status: currentOrder.status,
                            has_fire_batches: hasFireBatches
                        }
                    }
                });

                await tx.fire_batches.deleteMany({ where: { order_id: id } });
            }

            // 5. Automatic Item status promotion on 'SERVED'
            if (data.status === 'SERVED') {
                await tx.order_items.updateMany({
                    where: { order_id: id, item_status: { in: ['DONE', 'PENDING', 'PREPARING'] } },
                    data: { item_status: 'SERVED' }
                });
            }

            // 6. Handle Order Items Update (Robut Backend-Driven Sync v4.6)
            const itemsToUpdate = data.items || data.order_items;
            if (itemsToUpdate) {
                const statusWeight: { [key: string]: number } = {
                    'DRAFT': 0, 'PENDING': 1, 'PREPARING': 2, 'DONE': 3,
                    'SERVED': 4, 'CANCELLED': 5, 'VOIDED': 6, 'SKIPPED': 7
                };

                const existingItems = await tx.order_items.findMany({ where: { order_id: id } });
                const claimedIds = new Set<string>();

                // Pre-fetch menu metadata for NEW items to ensure KDS info is populated
                const newMenuItemsIds = [...new Set(itemsToUpdate.filter((i: any) => !i.id || !existingItems.find(ei => ei.id === i.id)).map((i: any) => i.menu_item_id))];
                const menuItemsMetadata = newMenuItemsIds.length > 0 ? await tx.menu_items.findMany({
                    where: { id: { in: newMenuItemsIds as string[] } }
                }) : [];

                // Task 04b closure: resolve the item matching BEFORE any write, so an
                // unauthorized skip is refused up front instead of being discovered after
                // this transaction has already updated other items. `matches` is computed
                // with the identical rule the loop below uses (exact id, then the legacy
                // id-less fallback, with the same evolving claimedIds) so the two can
                // never disagree about which line a submitted row refers to.
                const matches = this.resolveItemMatches(itemsToUpdate, existingItems, statusWeight);

                this.assertNoUnapprovedSkip({
                    orderId: id,
                    itemsToUpdate,
                    existingItems,
                    matches,
                    actorId: (data as any).authorized_by || (data as any).manager_id || null
                });

                for (const [index, item] of itemsToUpdate.entries()) {
                    const existing = matches.get(index) || null;

                    const incomingWeight = statusWeight[item.item_status] ?? 1;
                    const dbWeight = existing ? (statusWeight[existing.item_status as string] ?? 0) : 0;
                    
                    // Status Guard: Backend status > Frontend status -> Persist Backend
                    let finalStatus = dbWeight > incomingWeight 
                        ? existing!.item_status as string
                        : (item.item_status || 'PENDING');

                    if (existing) {
                        claimedIds.add(existing.id);

                        if (existing.quantity > item.quantity && ['DONE', 'SERVED'].includes(existing.item_status as string)) {
                            await tx.audit_logs.create({
                                data: {
                                    restaurant_id: currentOrder.restaurant_id,
                                    action_type: 'ITEM_QUANTITY_REDUCED',
                                    entity_type: 'ORDER_ITEM',
                                    entity_id: existing.id,
                                    details: {
                                        item_name: existing.item_name,
                                        old_quantity: existing.quantity,
                                        new_quantity: item.quantity,
                                        order_id: id
                                    }
                                }
                            });
                        }
                        await tx.order_items.update({
                            where: { id: existing.id },
                            data: { 
                                quantity: item.quantity,
                                total_price: Number((item.unit_price || item.price) * item.quantity),
                                item_status: finalStatus as any,
                                modifications: item.modifications 
                                    ? (typeof item.modifications === 'string' ? item.modifications : JSON.stringify(item.modifications)) : undefined,
                                variant_id: item.variant_id || undefined
                            }
                        });
                    } else {
                        const meta = menuItemsMetadata.find(m => m.id === item.menu_item_id);
                        const newItem = await tx.order_items.create({
                            data: {
                                id: (item.id && /^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$/i.test(item.id)) ? item.id : undefined, 
                                order_id: id,
                                menu_item_id: item.menu_item_id,
                                quantity: item.quantity,
                                unit_price: item.unit_price || item.price,
                                total_price: Number(item.total_price || (item.unit_price || item.price) * item.quantity),
                                item_name: item.item_name || item.name || meta?.name || 'Unknown Item',
                                category: item.category || meta?.category || 'General',
                                station: item.station || meta?.station || 'KITCHEN',
                                station_id: item.station_id || meta?.station_id || undefined,
                                item_status: (item.item_status || 'PENDING') as any,
                                variant_id: item.variant_id || undefined,
                                modifications: item.modifications ? (typeof item.modifications === 'string' ? item.modifications : JSON.stringify(item.modifications)) : undefined
                            }
                        });
                        claimedIds.add(newItem.id);
                    }
                }

                // Never delete fired items (PENDING+) even if the frontend forgot them
                for (const existing of existingItems) {
                    if (!claimedIds.has(existing.id)) {
                        if (statusWeight[existing.item_status as string] === 0) { // Only delete DRAFT
                            await tx.order_items.delete({ where: { id: existing.id } });
                        } else if (['DONE', 'SERVED'].includes(existing.item_status as string)) {
                            // Task 04b closure: omitting a served line silently zeroed it to
                            // SKIPPED, a third way to skip without approval. assertNoUnapprovedSkip
                            // has already refused this payload before any write, so reaching
                            // here means the gate was bypassed — refuse rather than skip.
                            throw this.skipApprovalRequired(
                                'omitted_served_item',
                                existing.id,
                                { order_id: id, from_state: existing.item_status, actor_id: (data as any).authorized_by || (data as any).manager_id || null }
                            );
                        }
                    }
                }
            }

            // 7. Audit Logic
            const dineInRecord = Array.isArray(currentOrder.dine_in_orders) ? currentOrder.dine_in_orders[0] : currentOrder.dine_in_orders;
            if (dineInRecord && data.guest_count != null && data.guest_count < (dineInRecord as any).guest_count) {
                await tx.audit_logs.create({
                    data: {
                        action_type: 'GUEST_COUNT_REDUCTION',
                        entity_type: 'ORDER',
                        entity_id: id,
                        staff_id: data.manager_id || data.authorized_by,
                        details: { old_count: (dineInRecord as any).guest_count, new_count: data.guest_count }
                    }
                });
            }

            await this.updateExtension(tx, id, data);

            // 8. Recalculate Totals
            const breakdown = (data as any).breakdown;
            await this.recalculateTotals(tx, id, breakdown ? {
                tax: breakdown.tax, serviceCharge: breakdown.serviceCharge, deliveryFee: breakdown.deliveryFee,
                discount: breakdown.discount, tax_enabled: breakdown.tax_enabled, service_charge_enabled: breakdown.service_charge_enabled,
                delivery_fee_enabled: breakdown.delivery_fee_enabled, tax_type: breakdown.tax_type, tax_exempt: breakdown.tax_exempt,
                discount_type: breakdown.discount_type, discount_value: breakdown.discount_value, discountReason: breakdown.discountReason
            } : undefined);

            // 9. Return full order
            const finalOrder = await tx.orders.findUnique({
                where: { id },
                include: {
                    order_items: { include: { menu_item_variants: true } },
                    dine_in_orders: true, takeaway_orders: true, delivery_orders: true, reservation_orders: true
                }
            });
            if (!finalOrder) throw new Error('Order lost after update');
            return finalOrder as orders;
            }, { timeout: 20000, maxWait: 20000 });
        } catch (error: any) {
            // Task 04b closure: the refusal is thrown inside the transaction so that
            // NOTHING is persisted — not the skip, and not the unrelated edits that
            // were requested alongside it. The audit row is written here, after the
            // rollback, because an audit written in the aborted transaction would be
            // discarded together with everything else.
            if (error?.audit?.reason) {
                await this.auditRefusedSkip(restaurantId, id, error.audit);
            }
            throw error;
        }
    }

    protected mapStatusToPrisma(status: string | undefined): any {
        if (!status) return 'ACTIVE';
        const map: Record<string, string> = {
            'PENDING': 'ACTIVE',
            'PREPARING': 'ACTIVE',
            // 'SERVED' should stay as 'SERVED' (it's in the Prisma enum)
            'BILL_REQUESTED': 'BILL_REQUESTED',
            'PAID': 'CLOSED',
            'VOID': 'VOIDED'
        };
        return (map[status] || status) as any;
    }

    /**
     * Task 04b closure: resolve which stored line each submitted row refers to.
     *
     * Pure and side-effect free, replicating the historical matching rule exactly
     * (exact id first, then the legacy id-less fallback against the not-yet-claimed
     * set, only for non-terminal stored states) so the authorization pre-flight and
     * the write loop below can never disagree about the same payload.
     */
    private resolveItemMatches(
        itemsToUpdate: any[],
        existingItems: any[],
        statusWeight: { [key: string]: number }
    ): Map<number, any> {
        const matches = new Map<number, any>();
        const claimed = new Set<string>();

        itemsToUpdate.forEach((item, index) => {
            let existing = item.id ? existingItems.find(ei => ei.id === item.id) : null;

            if (!existing && !item.id) {
                existing = existingItems.find(ei =>
                    ei.menu_item_id === item.menu_item_id &&
                    !claimed.has(ei.id) &&
                    (statusWeight[ei.item_status!] < 4) // Only adopt non-terminal states
                );
            }

            matches.set(index, existing);
            if (existing) claimed.add(existing.id);
        });

        return matches;
    }

    /**
     * Task 04b closure: refuse every way the generic order-update path could reach
     * `SKIPPED`, before this transaction writes anything.
     *
     * A skip is an approval-gated business fact, so it may only be produced by the
     * approval workflow (own manager PIN, tenant-scoped, no self-approval). This path
     * never approves anything: it refuses, and the refusal is audited durably by the
     * caller. Three ways in, all closed here:
     *   1. `item_status: 'SKIPPED'` supplied by the caller (the status weight of 7
     *      beats every stored weight, so it would be written verbatim).
     *   2. a served line zeroed by quantity.
     *   3. a served line simply omitted from the payload, which used to be zeroed to
     *      SKIPPED implicitly.
     */
    private assertNoUnapprovedSkip(input: {
        orderId: string;
        itemsToUpdate: any[];
        existingItems: any[];
        matches: Map<number, any>;
        actorId: string | null;
    }): void {
        const { orderId, itemsToUpdate, existingItems, matches, actorId } = input;

        // 1. Caller-supplied SKIPPED.
        for (const [index, item] of itemsToUpdate.entries()) {
            if (item.item_status === 'SKIPPED') {
                const existing = matches.get(index);
                throw this.skipApprovalRequired(
                    'caller_supplied_skipped_status',
                    existing?.id || null,
                    { order_id: orderId, submitted_item_id: item.id || null, from_state: existing?.item_status || null, actor_id: actorId }
                );
            }
        }

        // 2. A served line zeroed by quantity.
        for (const [index, item] of itemsToUpdate.entries()) {
            const existing = matches.get(index);
            if (existing && item.quantity === 0 && ['DONE', 'SERVED'].includes(existing.item_status as string)) {
                throw this.skipApprovalRequired(
                    'zeroed_served_item',
                    existing.id,
                    { order_id: orderId, from_state: existing.item_status, actor_id: actorId }
                );
            }
        }

        // 3. A served line omitted from the payload.
        const claimedIds = new Set<string>([...matches.values()].filter(Boolean).map((ei: any) => ei.id));
        for (const existing of existingItems) {
            if (!claimedIds.has(existing.id) && ['DONE', 'SERVED'].includes(existing.item_status as string)) {
                throw this.skipApprovalRequired(
                    'omitted_served_item',
                    existing.id,
                    { order_id: orderId, from_state: existing.item_status, actor_id: actorId }
                );
            }
        }
    }

    /**
     * Build the refusal. The `audit` payload survives the rollback of the enclosing
     * transaction and is written by the caller, so a refused skip is never silent.
     */
    private skipApprovalRequired(
        reason: string,
        orderItemId: string | null,
        details: Record<string, unknown>
    ): any {
        return {
            statusCode: 403,
            code: 'SKIP_APPROVAL_REQUIRED',
            message: 'Skipping an item requires manager approval: use the skip approval endpoint',
            audit: { reason, order_item_id: orderItemId, details }
        };
    }

    /** Durable record of a skip refused by the generic order-update path. */
    private async auditRefusedSkip(
        restaurantId: string,
        orderId: string,
        audit: { reason: string; order_item_id: string | null; details?: Record<string, unknown> }
    ): Promise<void> {
        try {
            await prisma.audit_logs.create({
                data: {
                    restaurant_id: restaurantId,
                    staff_id: (audit.details?.actor_id as string) || null,
                    action_type: 'SKIP_APPROVAL_DENIED',
                    entity_type: audit.order_item_id ? 'order_item' : 'ORDER',
                    entity_id: audit.order_item_id || orderId,
                    details: {
                        reason: audit.reason,
                        source: 'order_update',
                        order_id: orderId,
                        ...(audit.details || {})
                    },
                    created_at: new Date()
                }
            });
        } catch {
            // An audit write must never mask the refusal that is being returned.
        }
    }

    async getOrderDetails(id: string, restaurantId: string): Promise<orders | null> {
        const order = await prisma.orders.findUnique({
            where: { id, restaurant_id: restaurantId },
            include: {
                order_items: {
                    include: {
                        menu_item_variants: true
                    }
                },
                dine_in_orders: true,
                takeaway_orders: true,
                delivery_orders: true,
                reservation_orders: true
            }
        });
        return order;
    }

    abstract validateOrder(data: CreateOrderDTO, context?: 'DRAFT' | 'FIRE'): { valid: boolean; errors: string[] };

    protected validateCommon(data: CreateOrderDTO, context?: 'DRAFT' | 'FIRE'): string[] {
        const errors: string[] = [];
        if (context === 'FIRE') {
            if (!data.items || data.items.length === 0) {
                errors.push('Cannot fire an empty order');
            }
        }
        return errors;
    }

    protected abstract createExtension(tx: Prisma.TransactionClient, orderId: string, data: CreateOrderDTO): Promise<void>;

    protected abstract updateExtension(tx: Prisma.TransactionClient, orderId: string, data: UpdateOrderDTO): Promise<void>;

    /**
     * Centralized logic to calculate order financials (Tax, SC, Delivery Fee).
     * Priority: if the order has a pre-calculated breakdown from the POS (respecting
     * user's on-screen toggles), use it directly. Otherwise fall back to restaurant config.
     */
    protected async recalculateTotals(
        tx: Prisma.TransactionClient,
        orderId: string,
        overrideBreakdown?: { 
          tax?: number; 
          serviceCharge?: number; 
          deliveryFee?: number; 
          discount?: number; 
          total?: number;
          tax_enabled?: boolean;
          service_charge_enabled?: boolean;
          delivery_fee_enabled?: boolean;
          tax_type?: TaxType;
          tax_exempt?: boolean;
          discount_type?: string;
          discount_value?: number;
          discountReason?: string;
        }
    ): Promise<void> {
        // 1. Fetch Order and its Items
        const order = await tx.orders.findUnique({
            where: { id: orderId },
            include: { restaurants: true }
        });

        if (!order || !order.restaurants) return;

        const orderItems = await tx.order_items.findMany({
            where: { order_id: orderId }
        });

        // 2. Fetch order_type_defaults for mandatory charge config
        const config = await tx.order_type_defaults.findUnique({
            where: {
                restaurant_id_order_type: {
                    restaurant_id: order.restaurant_id,
                    order_type: order.type
                }
            }
        });

        if (!config) {
            throw new Error(`Critical Error: No order type defaults found for restaurant ${order.restaurant_id} and type ${order.type}`);
        }

        // Step 1 - Subtotal from items
        const subtotal = orderItems.reduce((sum, item) => sum + Number(item.total_price || 0), 0);
        
        // Step 2 - Apply discount → taxable_amount
        const discountAmount = Number(overrideBreakdown?.discount ?? order.discount ?? 0);
        if (discountAmount < 0) {
            throw new Error('Invalid discount: negative values are not allowed');
        }
        if (discountAmount > subtotal) {
            throw new Error('Invalid discount: discount cannot exceed subtotal');
        }

        const maxDiscountRate = Number(config.discount_max) / 100;
        const maxAllowedDiscount = subtotal * maxDiscountRate;
        if (discountAmount > maxAllowedDiscount) {
            throw new Error(`Invalid discount: exceeds maximum allowed discount of ${config.discount_max}%`);
        }

        const taxable_amount = Math.max(0, subtotal - discountAmount);

        // Step 3 - Tax
        // Override Priority: order.tax_exempt (manual override) > config defaults
        const isTaxExempt = overrideBreakdown?.tax_exempt ?? order.tax_exempt ?? false;
        const currentTaxType = overrideBreakdown?.tax_type ?? order.tax_type ?? (config.tax_type as TaxType);
        const taxRate = Number(config.tax_rate);
        const taxEnabled = config.tax_enabled;

        let tax_amount = 0;
        if (isTaxExempt || !taxEnabled) {
            tax_amount = 0;
        } else {
            if (currentTaxType === 'INCLUSIVE') {
                // taxAmount = taxableAmount × rate / (100 + rate)
                tax_amount = (taxable_amount * taxRate) / (100 + taxRate);
            } else {
                // taxAmount = taxableAmount × rate / 100
                tax_amount = (taxable_amount * taxRate) / 100;
            }
        }

        // Step 4 - SVC on NET amount (after extracting embedded tax for INCLUSIVE)
        // This matches billEngine.ts: SVC is always on the pre-tax base.
        const svcEnabled = overrideBreakdown?.service_charge_enabled ?? config.svc_enabled;
        const svcRate = Number(config.svc_rate);
        let svc_amount = 0;
        if (svcEnabled) {
            const svcBase = currentTaxType === 'INCLUSIVE'
                ? (taxable_amount - tax_amount)   // Net amount (tax extracted)
                : taxable_amount;                  // Already net for EXCLUSIVE
            svc_amount = (svcBase * svcRate) / 100;
        }

        // Step 5 - Delivery fee added flat at end (not taxable)
        let delivery_fee = 0;
        if (order.type === 'DELIVERY') {
            const deliveryFeeEnabled = overrideBreakdown?.delivery_fee_enabled ?? true;
            delivery_fee = deliveryFeeEnabled ? Number(overrideBreakdown?.deliveryFee ?? config.delivery_fee) : 0;
        }

        // Step 6 - Total
        // If INCLUSIVE: taxable_amount already includes tax_amount.
        // If EXCLUSIVE: taxable_amount needs tax_amount added.
        let total = 0;
        if (currentTaxType === 'INCLUSIVE') {
            total = taxable_amount + svc_amount + delivery_fee;
        } else {
            total = taxable_amount + tax_amount + svc_amount + delivery_fee;
        }

        // Rounding: line items precise to 2 decimal places, grand total to nearest 10
        const raw_total = Math.round(total * 100) / 100;
        const rounded = {
            subtotal: Math.round(subtotal * 100) / 100,
            discount_amount: Math.round(discountAmount * 100) / 100,
            taxable_amount: Math.round(taxable_amount * 100) / 100,
            tax_amount: Math.round(tax_amount * 100) / 100,
            svc_amount: Math.round(svc_amount * 100) / 100,
            delivery_fee: Math.round(delivery_fee * 100) / 100,
            total: Math.round(raw_total / 10) * 10  // Round to nearest 10
        };

        // Fetch existing breakdown to preserve UI-only fields
        const existingBreakdown = (order.breakdown as any) || {};

        const breakdown = {
            // Preserve UI-only fields from previous save
            discount_type: overrideBreakdown?.discount_type ?? existingBreakdown.discount_type ?? 'flat',
            discount_value: overrideBreakdown?.discount_value ?? existingBreakdown.discount_value ?? rounded.discount_amount,
            discountReason: overrideBreakdown?.discountReason ?? existingBreakdown.discountReason ?? '',
            tax_enabled: overrideBreakdown?.tax_enabled ?? existingBreakdown.tax_enabled ?? config.tax_enabled ?? true,
            service_charge_enabled: overrideBreakdown?.service_charge_enabled ?? existingBreakdown.service_charge_enabled ?? config.svc_enabled ?? false,
            delivery_fee_enabled: overrideBreakdown?.delivery_fee_enabled ?? existingBreakdown.delivery_fee_enabled ?? (order.type === 'DELIVERY'),
            // Financial fields (always recalculated)
            subtotal: rounded.subtotal,
            discount_amount: rounded.discount_amount,
            taxable_amount: rounded.taxable_amount,
            tax_rate: taxRate,
            tax_type: currentTaxType,
            tax_amount: rounded.tax_amount,
            tax_exempt: isTaxExempt,
            svc_rate: svcRate,
            svc_amount: rounded.svc_amount,
            delivery_fee: rounded.delivery_fee,
            raw_total: raw_total,       // Precise 2dp total (for accounting/ledger)
            total: rounded.total        // Rounded to nearest 10 (customer-facing)
        };

        // 3. Update Order Record
        await tx.orders.update({
            where: { id: orderId },
            data: {
                tax: rounded.tax_amount,
                service_charge: rounded.svc_amount,
                delivery_fee: rounded.delivery_fee,
                discount: rounded.discount_amount,
                total: rounded.total,
                tax_type: currentTaxType,
                tax_exempt: isTaxExempt,
                breakdown: breakdown as any
            }
        });
    }

    async fireOrderToKitchen(orderId: string, restaurantId: string, io: any, metadata?: { staffId: string; sessionId?: string }): Promise<orders> {
        // 1. Validation before Firing
        const currentOrder = await this.getOrderDetails(orderId, restaurantId);
        if (!currentOrder) throw new Error('Order not found');

        const deliveryData = (currentOrder as any).delivery_orders?.[0] || {};
        const validation = this.validateOrder({
            ...currentOrder,
            status: currentOrder.status || 'ACTIVE',
            type: currentOrder.type as any,
            items: (currentOrder as any).order_items,
            customer_name: deliveryData.customer_name || currentOrder.customer_name,
            customer_phone: deliveryData.customer_phone || currentOrder.customer_phone,
            delivery_address: deliveryData.delivery_address || currentOrder.delivery_address
        } as any, 'FIRE');

        if (!validation.valid) {
            throw new Error(`Validation failed for firing: ${validation.errors.join(', ')}`);
        }

        return await prisma.$transaction(async (tx) => {
            // 2. Fetch order items with preparation requirements
            const items = await tx.order_items.findMany({
                where: { order_id: orderId },
                include: { menu_items: true }
            });

            // 2.1 Calculate new version number for batch
            const lastBatch = await tx.fire_batches.findFirst({
                where: { order_id: orderId },
                orderBy: { version_number: 'desc' }
            });
            const nextVersion = (lastBatch?.version_number || 0) + 1;

            // 2.2 Create Fire Batch
            const batch = await tx.fire_batches.create({
                data: {
                    order_id: orderId,
                    version_number: nextVersion,
                    created_by_user_id: metadata?.staffId || '00000000-0000-0000-0000-000000000000',
                    metadata_json: { sessionId: metadata?.sessionId }
                }
            });

            const updatedItems = [];

            // 2.3 Status Splitting: PENDING for items requiring prep, DONE for others
            for (const item of items) {
                // Only fire items that are currently DRAFT or were recalled
                if (item.item_status !== 'DRAFT') continue;

                const shouldFire = item.menu_items?.requires_prep ?? true;
                const newStatus = shouldFire ? 'PENDING' : 'DONE';

                const updatedItem = await tx.order_items.update({
                    where: { id: item.id },
                    data: {
                        item_status: newStatus as any,
                        fire_batch_id: batch.id,
                        fired_at: new Date(),
                        started_at: new Date(),
                        station_id: item.station_id || item.menu_items?.station_id,
                        status_updated_by: metadata?.staffId,
                        status_updated_at: new Date()
                    }
                });

                if (newStatus === 'PENDING') {
                    updatedItems.push(updatedItem);
                }
            }

            // 3. Update Overall Order Status to ACTIVE
            const order = await tx.orders.update({
                where: { id: orderId },
                data: {
                    status: 'ACTIVE',
                    updated_at: new Date(),
                    last_action_at: new Date(),
                    last_action_desc: `Order fired (Batch v${nextVersion})`
                }
            });

            // 4. Socket.IO Trigger
            if (updatedItems.length > 0) {
                io.to(`restaurant:${order.restaurant_id}`).emit('NEW_KITCHEN_ORDER', {
                    order_id: orderId,
                    restaurant_id: order.restaurant_id,
                    items: updatedItems,
                    fired_at: batch.created_at,
                    batch_id: batch.id,
                    version: nextVersion
                });
            }

            // 5. Fetch Final State for Socket Broadcast
            const finalOrder = await tx.orders.findUnique({
                where: { id: orderId },
                include: {
                    order_items: { include: { menu_item_variants: true } },
                    dine_in_orders: true, takeaway_orders: true, delivery_orders: true, reservation_orders: true
                }
            });

            if (finalOrder) {
                io.to(`restaurant:${finalOrder.restaurant_id}`).emit('db_change', { 
                    table: 'orders', 
                    eventType: 'UPDATE', 
                    data: finalOrder 
                });
            }

            return finalOrder || order;
        });
    }

    async recallOrderBatch(orderId: string, io: any, metadata: { staffId: string; sessionId?: string }): Promise<orders> {
        return await prisma.$transaction(async (tx) => {
            // 1. Find the latest active batch
            const latestBatch = await tx.fire_batches.findFirst({
                where: { order_id: orderId, recalled_at: null },
                orderBy: { created_at: 'desc' }
            });

            if (!latestBatch) {
                throw new Error('No active fire batch found to recall');
            }

            // 2. Check 60-second window
            const elapsedSeconds = (new Date().getTime() - latestBatch.created_at.getTime()) / 1000;
            if (elapsedSeconds > 60) {
                throw new Error('Recall window (60s) has expired. Manager approval required to skip items.');
            }

            // 3. Check if any items are already being prepared
            const itemsInBatch = await tx.order_items.findMany({
                where: { fire_batch_id: latestBatch.id }
            });

            const alreadyPreparing = itemsInBatch.some(it => it.item_status === 'PREPARING' || it.item_status === 'DONE');
            if (alreadyPreparing) {
                throw new Error('Some items in this batch are already being prepared. Cannot recall.');
            }

            // 4. Perform Recall
            await tx.fire_batches.update({
                where: { id: latestBatch.id },
                data: {
                    recalled_at: new Date(),
                    recalled_by: metadata.staffId
                }
            });

            // Revert items to DRAFT
            await tx.order_items.updateMany({
                where: { fire_batch_id: latestBatch.id, item_status: 'PENDING' },
                data: {
                    item_status: 'DRAFT' as any,
                    fire_batch_id: null,
                    fired_at: null,
                    status_updated_by: metadata.staffId,
                    status_updated_at: new Date()
                }
            });

            // 5. Notify KDS to remove items
            io.to(`restaurant:${latestBatch.order_id}`).emit('RECALL_KITCHEN_ORDER', {
                order_id: orderId,
                batch_id: latestBatch.id
            });

            const finalOrder = await tx.orders.findUnique({
                where: { id: orderId },
                include: { order_items: true }
            });
            if (!finalOrder) throw new Error('Order lost after recall');
            
            io.to(`restaurant:${finalOrder.restaurant_id}`).emit('db_change', {
                table: 'orders',
                eventType: 'UPDATE',
                data: finalOrder
            });

            return finalOrder;
        });
    }

    async deleteOrder(restaurantId: string, id: string): Promise<boolean> {
        return await prisma.$transaction(async (tx) => {
            const order = await tx.orders.findUnique({
                where: { id }
            });

            if (!order) return false;
            if (order.restaurant_id !== restaurantId) {
                throw new Error('Access denied: Order does not belong to this restaurant');
            }

            // 1. Rollback table status if it was DINE_IN
            if (order.type === 'DINE_IN' && order.table_id) {
                await tx.tables.update({
                    where: { id: order.table_id },
                    data: {
                        status: 'AVAILABLE',
                        active_order_id: null
                    }
                });
            }

            // 2. Delete related records (FK constraints)
            await tx.order_items.deleteMany({ where: { order_id: id } });
            await tx.fire_batches.deleteMany({ where: { order_id: id } });
            await tx.order_intelligence.deleteMany({ where: { order_id: id } });
            await tx.dine_in_orders.deleteMany({ where: { order_id: id } });
            await tx.takeaway_orders.deleteMany({ where: { order_id: id } });
            await tx.delivery_orders.deleteMany({ where: { order_id: id } });
            await tx.reservation_orders.deleteMany({ where: { order_id: id } });
            await tx.transactions.deleteMany({ where: { order_id: id } });

            // 3. Delete the order
            await tx.orders.delete({ where: { id } });

            return true;
        });
    }
}
