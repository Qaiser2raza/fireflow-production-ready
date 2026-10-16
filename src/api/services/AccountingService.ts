import { Decimal } from '@prisma/client/runtime/library';
import { journalEntryService } from './JournalEntryService';
import { prisma } from '../../shared/lib/prisma';
import { toUTCRange } from '../../shared/utils/dateUtils';

export type TransactionType = 'DEBIT' | 'CREDIT';
export type ReferenceType = 'ORDER' | 'SETTLEMENT' | 'PAYOUT' | 'STOCK_IN' | 'OPENING_BALANCE' | 'ADJUSTMENT' | 'RIDER_SHIFT' | 'VOID_ORDER' | 'REFUND' | 'ORDER_REVERSAL';

export interface LedgerEntryData {
    restaurantId: string;
    accountId?: string; // Staff ID (Rider) or Vendor ID
    transactionType: TransactionType;
    amount: number | Decimal;
    referenceType: ReferenceType;
    referenceId?: string;
    description?: string;
    processedBy?: string;
}

export class AccountingService {
    /**
     * Creates an atomic ledger entry.
     */
    async createLedgerEntry(data: LedgerEntryData, tx?: any) {
        const db = tx || prisma;
        const amount = new Decimal(data.amount.toString());

        return await db.ledger_entries.create({
            data: {
                restaurant_id: data.restaurantId,
                account_id: data.accountId,
                transaction_type: data.transactionType,
                amount: amount,
                reference_type: data.referenceType,
                reference_id: data.referenceId,
                description: data.description,
                processed_by: data.processedBy
            }
        });
    }

    /**
     * Records a sale in the ledger (Double-Entry).
     * Impacts: Credit Revenue, Debit Asset (Cash Drawer or Rider).
     */
    async recordOrderSale(orderId: string, restaurantId: string, tx?: any, paymentOverride?: { amount: number, paymentMethod: string }) {
        const db = tx || prisma;

        // 0. Check if revenue already recorded for this order (Idempotency)
        const existingRevenue = await db.ledger_entries.findFirst({
            where: {
                reference_id: orderId,
                reference_type: 'ORDER',
                transaction_type: 'CREDIT',
                account_id: null // Revenue entries have no account_id
            }
        });

        if (existingRevenue) return;

        // Fetch full order details — scoped to tenant
        const order = await db.orders.findUnique({
            where: { id: orderId, restaurant_id: restaurantId }
        });

        if (!order) return;

        // Guard: Only journal orders that are in a settled state.
        // CLOSED = fully paid dine-in/takeaway. DELIVERED = delivery revenue recognised at handoff.
        // Partial or open orders must not be journalled — the imbalance guard would reject them anyway,
        // but this guard prevents the error from bubbling up to the user.
        if (order.status !== 'CLOSED' && order.status !== 'DELIVERED') {
            console.warn(`[Accounting] recordOrderSale skipped — Order #${order.order_number} status is '${order.status}'. Only CLOSED or DELIVERED orders are journalled.`);
            return;
        }

        const totalAmount = new Decimal(order.total);

        // 1. CREDIT: Sales Revenue (Increase Revenue)
        await this.createLedgerEntry({
            restaurantId: order.restaurant_id,
            transactionType: 'CREDIT',
            amount: totalAmount,
            referenceType: 'ORDER',
            referenceId: order.id,
            description: `Sales Revenue from ${order.type} Order #${order.order_number || order.id.slice(-6)}`,
            processedBy: order.last_action_by
        }, db);

        // 2. DEBIT: Asset Account(s)
        // Fetch all PAID transactions for this order to handle split payments
        const transactions = await db.transactions.findMany({
            where: { 
                order_id: orderId,
                status: 'PAID'
            }
        });

        if (transactions.length > 0) {
            // Process each transaction to record appropriate debits
            for (const t of transactions) {
                const amount = new Decimal(t.amount);
                const method = t.payment_method;

                if (method === 'CREDIT' && order.customer_id) {
                    // Debit the Customer (Khata)
                    await this.createLedgerEntry({
                        restaurantId: order.restaurant_id,
                        accountId: order.customer_id,
                        transactionType: 'DEBIT',
                        amount: amount,
                        referenceType: 'ORDER',
                        referenceId: order.id,
                        description: `Credit Sale (Khata) – Order #${order.order_number || order.id.slice(-6)}`,
                        processedBy: order.last_action_by
                    }, db);

                    // Post to specialized Customer Ledger
                    await this.postCustomerLedger({
                        restaurantId: order.restaurant_id,
                        customerId: order.customer_id,
                        orderId: order.id,
                        amount: amount,
                        entryType: 'CHARGE',
                        description: `Order #${order.order_number || order.id.slice(-6)} charged to account`,
                        processedBy: order.last_action_by
                    }, db);
                } else if (order.type === 'DELIVERY' && order.assigned_driver_id && method !== 'CREDIT') {
                    // For deliveries paid via Cash/Card at door, the rider is responsible for the payout.
                    // Idempotency Guard: A provisional DEBIT may already exist from dispatch.
                    // If so, skip — the rider's ledger is already correctly debited.
                    const existingRiderDebit = await db.ledger_entries.findFirst({
                        where: {
                            reference_id: order.id,
                            reference_type: 'ORDER',
                            account_id: order.assigned_driver_id,
                            transaction_type: 'DEBIT'
                        }
                    });
                    if (!existingRiderDebit) {
                        await this.createLedgerEntry({
                            restaurantId: order.restaurant_id,
                            accountId: order.assigned_driver_id,
                            transactionType: 'DEBIT',
                            amount: amount,
                            referenceType: 'ORDER',
                            referenceId: order.id,
                            description: `${method} payment collected by rider for delivery #${order.order_number}`,
                            processedBy: order.last_action_by
                        }, db);
                    }
                } else {
                    // Standard Sale (Direct Cash/Card to business Asset account)
                    await this.createLedgerEntry({
                        restaurantId: order.restaurant_id,
                        transactionType: 'DEBIT',
                        amount: amount,
                        referenceType: 'ORDER',
                        referenceId: order.id,
                        description: `${method} received for ${order.type} order #${order.order_number}`,
                        processedBy: order.last_action_by
                    }, db);
                }
            }
        } else if (order.type === 'DELIVERY' && order.assigned_driver_id) {
            // Unpaid Delivery: Debit the Rider (Full amount).
            // Idempotency Guard: A provisional DEBIT may already exist from dispatch.
            const existingRiderDebit = await db.ledger_entries.findFirst({
                where: {
                    reference_id: order.id,
                    reference_type: 'ORDER',
                    account_id: order.assigned_driver_id,
                    transaction_type: 'DEBIT'
                }
            });
            if (!existingRiderDebit) {
                await this.createLedgerEntry({
                    restaurantId: order.restaurant_id,
                    accountId: order.assigned_driver_id,
                    transactionType: 'DEBIT',
                    amount: totalAmount,
                    referenceType: 'ORDER',
                    referenceId: order.id,
                    description: `Unpaid delivery debt assigned to rider #${order.order_number}`,
                    processedBy: order.last_action_by
                }, db);
            }
        } else {
            // Default Fallback: Debit Cash Drawer (Full amount)
            await this.createLedgerEntry({
                restaurantId: order.restaurant_id,
                transactionType: 'DEBIT',
                amount: totalAmount,
                referenceType: 'ORDER',
                referenceId: order.id,
                description: `Payment received for ${order.type} order #${order.order_number}`,
                processedBy: order.last_action_by
            }, db);
        }

        // ── Double-Entry: Post to Chart of Accounts journal ──────────────
        await journalEntryService.recordOrderSaleJournal(orderId, order.restaurant_id, db, paymentOverride);
    }

    /**
     * Records a provisional rider liability at dispatch.
     * Called atomically inside assign-driver transaction.
     * Creates: DEBIT [Rider Account] — representing cash value the rider now holds responsibility for.
     * This is a provisional entry. When the order is DELIVERED, recordOrderSale will
     * detect this entry and skip creating a duplicate debit.
     */
    async recordProvisionRiderDebt(data: {
        restaurantId: string;
        riderId: string;
        orderId: string;
        amount: number | Decimal;
        orderNumber: string;
        processedBy?: string;
    }, tx?: any) {
        const db = tx || prisma;
        const amount = new Decimal(data.amount.toString());

        // Idempotency: do not create if one already exists for this order+rider
        const existing = await db.ledger_entries.findFirst({
            where: {
                reference_id: data.orderId,
                reference_type: 'ORDER',
                account_id: data.riderId,
                transaction_type: 'DEBIT'
            }
        });
        if (existing) return existing;

        return await this.createLedgerEntry({
            restaurantId: data.restaurantId,
            accountId: data.riderId,
            transactionType: 'DEBIT',
            amount: amount,
            referenceType: 'ORDER',
            referenceId: data.orderId,
            description: `[PROVISIONAL] Rider liability at dispatch — Order #${data.orderNumber}`,
            processedBy: data.processedBy
        }, db);
    }

    /**
     * Reverses a provisional rider liability when a delivery fails or is
     * cancelled BEFORE successful delivery. The provisional DEBIT created by
     * recordProvisionRiderDebt is cleared by posting an equal CREDIT to the
     * rider account, keyed to the same order so the pair is auditable.
     *
     * Idempotent: a second call on the same order finds the existing reversal
     * and returns without writing again. Reversals are append-only; the
     * original provisional DEBIT is never edited (immutability).
     *
     * Scope: only reverses a provisional entry that actually exists. A
     * completed delivery's settlement is unaffected because its sale-side
     * entries are keyed to a different reference_type and this method only
     * touches provisional ORDER entries.
     */
    async reverseProvisionRiderDebt(data: {
        restaurantId: string;
        riderId: string;
        orderId: string;
        orderNumber: string;
        processedBy?: string;
    }, tx?: any): Promise<any> {
        if (!tx) {
            return await prisma.$transaction(async (innerTx) => {
                return await this.reverseProvisionRiderDebt(data, innerTx);
            });
        }
        const db = tx;

        // Guard: Do not reverse if the order has been successfully delivered,
        // closed/settled, or paid. Genuine customer cash and completed
        // deliveries must never be reversed via provisional debt reversal.
        const order = await db.orders.findFirst({
            where: {
                id: data.orderId,
                restaurant_id: data.restaurantId,
            },
            select: { status: true, payment_status: true },
        });
        if (order && (order.status === 'DELIVERED' || order.status === 'CLOSED' || order.payment_status === 'PAID')) {
            return null;
        }

        // Also guard against existing genuine paid transactions
        const paidTx = await db.transactions.findFirst({
            where: {
                order_id: data.orderId,
                status: 'PAID',
            },
        });
        if (paidTx) {
            return null;
        }

        // 1. Find the provisional DEBIT that must be reversed, AND lock it for
        //    the life of the caller's transaction. It is the entry created at
        //    dispatch: reference_type='ORDER', reference_id=orderId,
        //    account_id=riderId, transaction_type='DEBIT', description
        //    contains '[PROVISIONAL]'. If it does not exist, there is nothing to
        //    reverse — return without error (idempotent, safe to call twice).
        //
        //    The FOR UPDATE lock is what makes concurrent requests safe. A plain
        //    pre-insert findFirst is NOT enough: two simultaneous
        //    failure/cancellation requests can both read "no reversal yet"
        //    before either commits and then both post a CREDIT. Locking the
        //    provisional row serializes them — the second caller blocks until
        //    the first commits, and its subsequent idempotency check then sees
        //    the reversal the first caller wrote. This reuses the same
        //    SELECT … FOR UPDATE pattern postCustomerLedger uses for running
        //    balances, and needs no schema change.
        const provisionalRows: any[] = await db.$queryRaw`
            SELECT * FROM ledger_entries
            WHERE restaurant_id = ${data.restaurantId}::uuid
              AND reference_id = ${data.orderId}
              AND reference_type = 'ORDER'
              AND account_id = ${data.riderId}::uuid
              AND transaction_type = 'DEBIT'
              AND strpos(description, '[PROVISIONAL]') > 0
            LIMIT 1
            FOR UPDATE
        `;
        const provisional = provisionalRows[0] || null;
        if (!provisional) return null;

        // 2. Idempotency: a reversal already posted for this order means the
        //    liability was already cleared. Return it without writing again.
        //    Safe to rely on a plain read here because step 1 already holds the
        //    provisional row lock, so any concurrent caller that reaches this
        //    point has already waited for the earlier reversal to commit.
        const existingReversal = await db.ledger_entries.findFirst({
            where: {
                restaurant_id: data.restaurantId,
                reference_id: data.orderId,
                reference_type: 'ORDER_REVERSAL',
                account_id: data.riderId,
                transaction_type: 'CREDIT',
            },
        });
        if (existingReversal) return existingReversal;

        // 3. Post the reversal CREDIT. This mirrors the provisional DEBIT in
        //    amount so the rider's net liability for this order returns to zero.
        return await this.createLedgerEntry({
            restaurantId: data.restaurantId,
            accountId: data.riderId,
            transactionType: 'CREDIT',
            amount: provisional.amount,
            referenceType: 'ORDER_REVERSAL',
            referenceId: data.orderId,
            description: `[REVERSAL] Provisional rider liability reversed — Order #${data.orderNumber}`,
            processedBy: data.processedBy,
        }, db);
    }

    /**
     * Records a rider's cash settlement (Double-Entry).
     * Impacts: Debit Cash Drawer (Cash In), Credit Rider (Debt Out).
     */
    async recordRiderSettlement(data: {
        restaurantId: string;
        riderId: string;
        amountReceived: number | Decimal;
        orderIds: string[];
        processedBy: string;
        settlementId?: string;
        sessionId?: string;
    }, tx?: any) {
        const db = tx || prisma;
        const amount = new Decimal(data.amountReceived.toString());
        const sessionNote = data.sessionId ? ` [Session: ${data.sessionId.slice(-6)}]` : '';

        // 1. DEBIT: Cash Drawer (Increase Physical Cash)
        await this.createLedgerEntry({
            restaurantId: data.restaurantId,
            transactionType: 'DEBIT',
            amount: amount,
            referenceType: 'SETTLEMENT',
            referenceId: data.settlementId,
            description: `Cash received from rider for ${data.orderIds.length} orders${sessionNote}`,
            processedBy: data.processedBy
        }, db);

        // 2. CREDIT: Rider Ledger (Clear/Reduce Rider Debt)
        await this.createLedgerEntry({
            restaurantId: data.restaurantId,
            accountId: data.riderId,
            transactionType: 'CREDIT',
            amount: amount,
            referenceType: 'SETTLEMENT',
            referenceId: data.settlementId,
            description: `Rider debt reduced for ${data.orderIds.length} orders${sessionNote}`,
            processedBy: data.processedBy
        }, db);

        // ── Double-Entry Journal ─────────────────────────────────────────
        // Note: sessionId is captured in ledger_entries description — no separate journal field needed.
        await journalEntryService.recordRiderSettlementJournal({
            restaurantId: data.restaurantId,
            riderId: data.riderId,
            amount: data.amountReceived,
            settlementId: data.settlementId || `settle-${Date.now()}`,
            processedBy: data.processedBy
        }, db);
    }

    /**
     * Records any general payout or expense.
     */
    async recordPayout(data: {
        restaurantId: string;
        amount: number | Decimal;
        category: string;
        notes: string;
        processedBy: string;
        referenceId?: string;
    }, tx: any): Promise<void> {
        const db = tx;
        const amount = new Decimal(data.amount.toString());

        // 1. CREDIT: Cash Drawer (cash leaves)
        await this.createLedgerEntry({
            restaurantId: data.restaurantId,
            transactionType: 'CREDIT',
            amount: amount,
            referenceType: 'PAYOUT',
            referenceId: data.referenceId,
            description: `Payout [${data.category}]: ${data.notes}`,
            processedBy: data.processedBy
        }, db);

        // 2. DEBIT: Expense (cost recorded)
        await this.createLedgerEntry({
            restaurantId: data.restaurantId,
            transactionType: 'DEBIT',
            amount: amount,
            referenceType: 'PAYOUT',
            referenceId: data.referenceId,
            description: `Expense [${data.category}]: ${data.notes}`,
            processedBy: data.processedBy
        }, db);
    }

    /**
     * processPayout — called by the API route.
     * Creates the payout record, calls recordPayout for ledger entries,
     * and calls recordPayoutJournal for double-entry.
     * All inside a single DB transaction.
     */
    async processPayout(data: {
        restaurantId: string;
        staffId: string;
        amount: number;
        category: string;
        notes: string;
    }): Promise<any> {
        return await prisma.$transaction(async (tx) => {
            // 1. Create the payout record
            const payout = await tx.payouts.create({
                data: {
                    restaurant_id: data.restaurantId,
                    amount: new Decimal(data.amount.toString()),
                    category: data.category,
                    notes: data.notes,
                    processed_by: data.staffId as any,
                }
            });

            // 2. Record ledger entries (single-entry)
            await this.recordPayout({
                restaurantId: data.restaurantId,
                amount: data.amount,
                category: data.category,
                notes: data.notes,
                processedBy: data.staffId,
                referenceId: payout.id,
            }, tx);

            // 3. Record journal entries (double-entry)
            await journalEntryService.recordPayoutJournal({
                restaurantId: data.restaurantId,
                amount: data.amount,
                payoutId: payout.id,
                category: data.category,
                notes: data.notes,
                processedBy: data.staffId,
            }, tx);

            return payout;
        });
    }

    /**
     * Records issuing a float to a rider.
     * Impacts: Credit Cash Drawer (Cash Out), Debit Rider (Debt Up).
     */
    async recordFloatIssue(data: {
        restaurantId: string;
        riderId: string;
        amount: number | Decimal;
        processedBy: string;
        referenceId?: string; // Order ID or Session ID
    }, tx?: any) {
        const db = tx || prisma;
        const amount = new Decimal(data.amount.toString());

        if (amount.isZero()) return;

        // 1. CREDIT: Cash Drawer (Physical cash leaves)
        await this.createLedgerEntry({
            restaurantId: data.restaurantId,
            transactionType: 'CREDIT',
            amount: amount,
            referenceType: 'SETTLEMENT', // Using SETTLEMENT as the broad category for rider cash movements
            referenceId: data.referenceId,
            description: `Float issued to rider`,
            processedBy: data.processedBy
        }, db);

        // 2. DEBIT: Rider Ledger (Rider now owes this cash)
        await this.createLedgerEntry({
            restaurantId: data.restaurantId,
            accountId: data.riderId,
            transactionType: 'DEBIT',
            amount: amount,
            referenceType: 'SETTLEMENT',
            referenceId: data.referenceId,
            description: `Float received by rider`,
            processedBy: data.processedBy
        }, db);

        // 3. Double-Entry Journal Record
        await journalEntryService.recordFloatIssueJournal({
            restaurantId: data.restaurantId,
            riderId: data.riderId,
            amount: amount,
            settlementId: data.referenceId || `FLT-${Date.now()}`,
            processedBy: data.processedBy
        }, db);
    }

    /**
     * Records a customer payment (Double-Entry).
     * Impacts: Debit Cash Drawer (Cash In), Credit Customer Ledger (Debt Out).
     */
    async recordCustomerPayment(data: {
        restaurantId: string;
        customerId: string;
        amount: number | Decimal;
        paymentMethod: 'CASH' | 'CARD';
        processedBy: string;
        orderId?: string;
        entry_status?: string; // 'provisional' | 'approved' | 'adjusted'
    }, tx?: any) {
        const db = tx || prisma;
        const amount = new Decimal(data.amount.toString());

        // 1. DEBIT: Cash Drawer (Increase Physical Cash)
        await this.createLedgerEntry({
            restaurantId: data.restaurantId,
            transactionType: 'DEBIT',
            amount: amount,
            referenceType: 'SETTLEMENT',
            referenceId: data.orderId || `cust-${data.customerId}`,
            description: `Cash received from customer via ${data.paymentMethod}`,
            processedBy: data.processedBy
        }, db);

        // 2. CREDIT: Customer Ledger (Clear/Reduce Customer Debt)
        await this.createLedgerEntry({
            restaurantId: data.restaurantId,
            accountId: data.customerId,
            transactionType: 'CREDIT',
            amount: amount,
            referenceType: 'SETTLEMENT',
            referenceId: data.orderId || `cust-${data.customerId}`,
            description: `Customer debt reduced/advance received`,
            processedBy: data.processedBy
        }, db);

        // 2.1 Post to specialized Customer Ledger — honours entry_status for maker-checker
        return await this.postCustomerLedger({
            restaurantId: data.restaurantId,
            customerId: data.customerId,
            orderId: data.orderId,
            amount: amount,
            entryType: 'PAYMENT',
            description: `Payment received via ${data.paymentMethod}`,
            processedBy: data.processedBy,
            entry_status: data.entry_status,
        }, db);
    }

    /**
     * Records a top-up/prepaid deposit for a customer.
     */
    async topUpAccount(data: {
        restaurantId: string;
        customerId: string;
        amount: number | Decimal;
        paymentMethod: 'CASH' | 'CARD';
        processedBy: string;
        entry_status?: string; // 'provisional' | 'approved' | 'adjusted'
    }, tx?: any) {
        const db = tx || prisma;
        const amount = new Decimal(data.amount.toString());

        // 1. DEBIT: Cash Drawer
        await this.createLedgerEntry({
            restaurantId: data.restaurantId,
            transactionType: 'DEBIT',
            amount: amount,
            referenceType: 'SETTLEMENT',
            description: `Top-up/Deposit from customer via ${data.paymentMethod}`,
            processedBy: data.processedBy
        }, db);

        // 2. CREDIT: Customer (Legacy)
        await this.createLedgerEntry({
            restaurantId: data.restaurantId,
            accountId: data.customerId,
            transactionType: 'CREDIT',
            amount: amount,
            referenceType: 'SETTLEMENT',
            description: `Account top-up received`,
            processedBy: data.processedBy
        }, db);

        // 3. Post to Customer Ledger — honours entry_status for maker-checker
        return await this.postCustomerLedger({
            restaurantId: data.restaurantId,
            customerId: data.customerId,
            amount: amount,
            entryType: 'TOP_UP',
            description: `Prepaid Top-up via ${data.paymentMethod}`,
            processedBy: data.processedBy,
            entry_status: data.entry_status,
        }, db);
    }

    /**
     * Internal helper to post to the specialized customer_ledgers table.
     * Manages running balance for the customer.
     */
    private async postCustomerLedger(data: {
        restaurantId: string;
        customerId: string;
        orderId?: string;
        amount: Decimal | number;
        entryType: string; // keyof typeof CustomerLedgerEntryType
        description?: string;
        processedBy?: string;
        entry_status?: string; // 'provisional' | 'approved' | 'adjusted'
    }, tx?: any) {
        const db = tx || prisma;
        const amount = new Decimal(data.amount.toString());
        
        // Calculate new balance with concurrency lock if in transaction
        let currentBalance = new Decimal(0);
        if (tx) {
            // Step 1: Lock the latest ledger entry for this customer to prevent race conditions
            const lastEntry: any[] = await tx.$queryRaw`
                SELECT amount FROM customer_ledgers 
                WHERE restaurant_id = ${data.restaurantId}::uuid AND customer_id = ${data.customerId}::uuid 
                ORDER BY created_at DESC, id DESC 
                LIMIT 1 
                FOR UPDATE
            `;
            currentBalance = lastEntry.length > 0 ? new Decimal(lastEntry[0].amount.toString()) : new Decimal(0);
        } else {
            // Fallback for non-transactional calls (no lock)
            currentBalance = await this.getCustomerBalance(data.restaurantId, data.customerId, db);
        }

        
        let newBalance = currentBalance;
        if (data.entryType === 'CHARGE') {
            newBalance = currentBalance.plus(amount);
        } else if (['PAYMENT', 'TOP_UP', 'REFUND'].includes(data.entryType)) {
            // PAYMENT/TOP_UP usually CR (Credit Account), decreasing the DEBIT (AR) balance
            // If balance represents DEBT, then PAYMENT reduces it.
            newBalance = currentBalance.minus(amount);
        } else if (data.entryType === 'ADJUSTMENT') {
            // For adjustments, amount is usually the DELTA. 
            // Positve = Increase Debt, Negative = Decrease Debt.
            newBalance = currentBalance.plus(amount);
        }

        return await db.customer_ledgers.create({
            data: {
                restaurant_id: data.restaurantId,
                customer_id: data.customerId,
                order_id: data.orderId,
                entry_type: data.entryType as any,
                amount: amount,
                balance_after: newBalance,
                description: data.description,
                processed_by: data.processedBy,
                entry_status: data.entry_status ?? 'approved', // default approved for management flows
            }
        });
    }

    /**
     * Internal helper to post to the specialized supplier_ledgers table.
     * Manages running balance for the supplier.
     */
    private async postSupplierLedger(data: {
        restaurantId: string;
        supplierId: string;
        payoutId?: string;
        amount: Decimal | number;
        entryType: string; // keyof typeof SupplierLedgerEntryType
        description?: string;
        processedBy?: string;
        entry_status?: string; // 'provisional' | 'approved' | 'adjusted'
    }, tx?: any) {
        const db = tx || prisma;
        const amount = new Decimal(data.amount.toString());

        // Calculate new balance
        // BILL increases balance (liability), PAYMENT reduces it.
        const currentBalance = await this.getSupplierBalance(data.restaurantId, data.supplierId, db);
        
        let newBalance = currentBalance;
        if (data.entryType === 'BILL') {
            newBalance = currentBalance.plus(amount);
        } else if (['PAYMENT', 'REFUND'].includes(data.entryType)) {
            newBalance = currentBalance.minus(amount);
        } else if (data.entryType === 'ADJUSTMENT') {
            newBalance = currentBalance.plus(amount);
        }

        return await db.supplier_ledgers.create({
            data: {
                restaurant_id: data.restaurantId,
                supplier_id: data.supplierId,
                payout_id: data.payoutId,
                entry_type: data.entryType as any,
                amount: amount,
                balance_after: newBalance,
                description: data.description,
                processed_by: data.processedBy,
                entry_status: data.entry_status ?? 'approved', // default approved for management flows
            }
        });
    }

    /**
     * Retrieves the latest balance from the customer_ledgers table.
     */
    async getCustomerBalance(restaurantId: string, customerId: string, tx?: any): Promise<Decimal> {
        const db = tx || prisma;
        const latestEntry = await db.customer_ledgers.findFirst({
            where: {
                restaurant_id: restaurantId,
                customer_id: customerId
            },
            orderBy: { created_at: 'desc' }
        });

        return latestEntry ? new Decimal(latestEntry.balance_after) : new Decimal(0);
    }

    async getSupplierBalance(restaurantId: string, supplierId: string, tx?: any): Promise<Decimal> {
        const db = tx || prisma;
        const latestEntry = await db.supplier_ledgers.findFirst({
            where: {
                restaurant_id: restaurantId,
                supplier_id: supplierId
            },
            orderBy: { created_at: 'desc' }
        });

        return latestEntry ? new Decimal(latestEntry.balance_after) : new Decimal(0);
    }

    /**
     * Calculates current balance for any account (Rider, Supplier, etc).
     */
    async getBalance(restaurantId: string, accountId: string) {
        const entries = await prisma.ledger_entries.findMany({
            where: {
                restaurant_id: restaurantId,
                account_id: accountId
            }
        });

        return entries.reduce((acc: Decimal, entry: any) => {
            const amt = new Decimal(entry.amount);
            return entry.transaction_type === 'DEBIT'
                ? acc.plus(amt)
                : acc.minus(amt);
        }, new Decimal(0));
    }

    /**
     * CASH SESSION (Z-REPORT) LOGIC
     */

    async openCashSession(data: {
        restaurantId: string;
        staffId: string;
        openingBalance: number | Decimal;
    }) {
        const existing = await prisma.cashier_sessions.findFirst({
            where: {
                restaurant_id: data.restaurantId,
                status: 'OPEN'
            }
        });

        if (existing) {
            throw new Error(`Session already open since ${existing.opened_at}`);
        }

        return await prisma.cashier_sessions.create({
            data: {
                restaurant_id: data.restaurantId,
                opened_by: data.staffId,
                opening_float: new Decimal(data.openingBalance.toString()),
                status: 'OPEN'
            }
        });
    }

    async getActiveSession(restaurantId: string) {
        return await prisma.cashier_sessions.findFirst({
            where: {
                restaurant_id: restaurantId,
                status: 'OPEN'
            }
        });
    }

    async closeCashSession(data: {
        sessionId: string;
        restaurantId: string;
        staffId: string;
        actualBalance: number | Decimal;
        notes?: string;
    }) {
        const session = await prisma.cashier_sessions.findUnique({
            where: { id: data.sessionId }
        });

        if (!session || session.status === 'CLOSED') {
            throw new Error('Valid open session required for closing');
        }

        if (session.restaurant_id !== data.restaurantId) {
            throw new Error('Session does not belong to this restaurant');
        }

        const actual = new Decimal(data.actualBalance.toString());

        // Calculate expected: Opening + All non-account Debits - All non-account Credits
        const entries = await prisma.ledger_entries.findMany({
            where: {
                restaurant_id: session.restaurant_id,
                created_at: { gte: session.opened_at },
                account_id: null
            }
        });

        let movement = new Decimal(0);
        entries.forEach((e: any) => {
            const amt = new Decimal(e.amount);
            if (e.transaction_type === 'DEBIT') movement = movement.plus(amt);
            else movement = movement.minus(amt);
        });

        const expected = new Decimal(session.opening_float).plus(movement);
        const variance = actual.minus(expected);

        return await prisma.cashier_sessions.update({
            where: { id: data.sessionId },
            data: {
                closed_at: new Date(),
                closed_by: data.staffId,
                expected_cash: expected,
                actual_cash: actual,
                difference: variance,
                status: 'CLOSED',
                notes: data.notes
            }
        });
    }

    /**
     * VOID ORDER (Reverses Sales, Payments, and Settlement Journals & Ledgers)
     */
    async recordOrderVoid(orderId: string, staffId: string, tx: any) {
        if (!tx) throw new Error("Transaction required to void order accounting records.");
        const db = tx;

        // 1. Reverse Double-Entry Journals
        await journalEntryService.reverseJournalByReference('ORDER_SALE', orderId, staffId, db);
        await journalEntryService.reverseJournalByReference('RIDER_SETTLEMENT', orderId, staffId, db);

        // Find associated transactions (like Customer Payments) to reverse their journals
        const transactions = await db.transactions.findMany({
            where: { order_id: orderId }
        });
        for (const t of transactions) {
            await journalEntryService.reverseJournalByReference('CUSTOMER_PAYMENT', t.id, staffId, db);
            if (t.transaction_ref) {
                await journalEntryService.reverseJournalByReference('CUSTOMER_PAYMENT', t.transaction_ref, staffId, db);
            }
        }

        // 2. Reverse Single-Entry Ledgers (Shift Drawer / Rider Debits)
        const ledgers = await db.ledger_entries.findMany({
            where: { 
                reference_type: { in: ['ORDER', 'SETTLEMENT'] }, 
                reference_id: orderId 
            }
        });

        for (const l of ledgers) {
            await this.createLedgerEntry({
                restaurantId: l.restaurant_id,
                accountId: l.account_id,
                transactionType: l.transaction_type === 'DEBIT' ? 'CREDIT' : 'DEBIT',
                amount: l.amount,
                referenceType: 'VOID_ORDER',
                referenceId: orderId,
                description: `VOID REVERSAL: ${l.description}`,
                processedBy: staffId
            }, db);
        }
    }

    /**
     * Retrieves current session metrics and calculated expected cash.
     */
    async getSessionMetrics(restaurantId: string, businessDate?: string) {
        let session;
        
        if (businessDate) {
            // Use restaurant timezone for correct day boundary calculation
            const { start, end } = await toUTCRange(restaurantId, businessDate);

            session = await prisma.cashier_sessions.findFirst({
                where: {
                    restaurant_id: restaurantId,
                    opened_at: { gte: start, lte: end }
                },
                orderBy: { opened_at: 'desc' }
            });
        } else {
            session = await this.getActiveSession(restaurantId);
        }

        if (!session) return null;

        const entries = await prisma.ledger_entries.findMany({
            where: {
                restaurant_id: restaurantId,
                created_at: { gte: session.opened_at }
            }
        });

        let cashSales = new Decimal(0);
        let payouts = new Decimal(0);
        let settlements = new Decimal(0);
        let totalRevenue = new Decimal(0);

        entries.forEach((e: any) => {
            const amt = new Decimal(e.amount);

            // 1. REVENUE (Credit, Reference=ORDER)
            // Note: This sums ALL sales (Cash + Card + Delivery)
            if (e.transaction_type === 'CREDIT' && e.reference_type === 'ORDER') {
                totalRevenue = totalRevenue.plus(amt);
            }

            // 2. CASH DRAWER MOVEMENTS (Account=NULL)
            if (!e.account_id) {
                // Cash In (Debit)
                if (e.transaction_type === 'DEBIT') {
                    if (e.reference_type === 'ORDER') cashSales = cashSales.plus(amt);
                    if (e.reference_type === 'SETTLEMENT') settlements = settlements.plus(amt);
                }
                // Cash Out (Credit)
                else {
                    if (e.reference_type === 'PAYOUT') payouts = payouts.plus(amt);
                    if (e.reference_type === 'SETTLEMENT') settlements = settlements.minus(amt); // Float Issue
                }
            }
        });

        const expectedCash = new Decimal(session.opening_float)
            .plus(cashSales)
            .plus(settlements) // Net settlements (In - Out)
            .minus(payouts);

        // Calculate order count for the session
        const orderCount = entries.filter(e => e.reference_type === 'ORDER' && e.transaction_type === 'CREDIT' && !e.account_id).length;

        return {
            ...session,
            metrics: {
                openingBalance: session.opening_float,
                cashSales,
                payouts,
                settlements,
                expectedCash,
                totalRevenue,
                orderCount
            }
        };
    }

    /**
     * Records a supplier payment.
     * Debits Accounts Payable (2020), Credits Cash (1000).
     */
    async recordSupplierPayment(data: {
        restaurantId: string;
        supplierId: string;
        amount: number | Decimal;
        notes: string;
        processedBy: string;
        referenceId?: string;
        entry_status?: string; // 'provisional' | 'approved' | 'adjusted'
    }, tx?: any) {
        const db = tx || prisma;
        const amount = new Decimal(data.amount.toString());

        // 1. CREDIT: Cash (cash leaves)
        await this.createLedgerEntry({
            restaurantId: data.restaurantId,
            transactionType: 'CREDIT',
            amount: amount,
            referenceType: 'PAYOUT',
            referenceId: data.referenceId,
            description: `Supplier payment: ${data.notes}`,
            processedBy: data.processedBy
        }, db);

        // 2. DEBIT: Accounts Payable (liability reduced)
        await this.createLedgerEntry({
            restaurantId: data.restaurantId,
            accountId: data.supplierId,
            transactionType: 'DEBIT',
            amount: amount,
            referenceType: 'PAYOUT',
            referenceId: data.referenceId,
            description: `Supplier payable reduced: ${data.notes}`,
            processedBy: data.processedBy
        }, db);

        // 3. Post supplier ledger entry — honours entry_status for maker-checker
        return await this.postSupplierLedger({
            restaurantId: data.restaurantId,
            supplierId: data.supplierId,
            amount: amount,
            entryType: 'PAYMENT',
            description: data.notes,
            processedBy: data.processedBy,
            entry_status: data.entry_status,
        }, db);
    }

    /**
     * Retrieves an array of all sessions and their metrics for a given date.
     */
    async getSessionsForDate(restaurantId: string, businessDate: string) {
        // Use restaurant timezone for correct day boundary calculation
        const { start: startOfDay, end: endOfDay } = await toUTCRange(restaurantId, businessDate);
        
        const sessions = await prisma.cashier_sessions.findMany({
            where: {
                restaurant_id: restaurantId,
                opened_at: { gte: startOfDay, lte: endOfDay }
            },
            include: {
                staff_cashier_sessions_opened_byTostaff: { select: { name: true } },
                staff_cashier_sessions_closed_byTostaff: { select: { name: true } }
            },
            orderBy: { opened_at: 'asc' }
        });

        const results = [];
        // We reuse getSessionMetrics for each session ID by just directly querying the entries for it
        for (const session of sessions) {
            const entries = await prisma.ledger_entries.findMany({
                where: {
                    restaurant_id: restaurantId,
                    created_at: { gte: session.opened_at, lte: session.closed_at || new Date() }
                }
            });

            let cashSales = new Decimal(0);
            let payouts = new Decimal(0);
            let settlements = new Decimal(0);
            let totalRevenue = new Decimal(0);

            entries.forEach((e: any) => {
                const amt = new Decimal(e.amount);

                if (e.transaction_type === 'CREDIT' && e.reference_type === 'ORDER') {
                    totalRevenue = totalRevenue.plus(amt);
                }

                if (!e.account_id) {
                    if (e.transaction_type === 'DEBIT') {
                        if (e.reference_type === 'ORDER') cashSales = cashSales.plus(amt);
                        if (e.reference_type === 'SETTLEMENT') settlements = settlements.plus(amt);
                    } else {
                        if (e.reference_type === 'PAYOUT') payouts = payouts.plus(amt);
                        if (e.reference_type === 'SETTLEMENT') settlements = settlements.minus(amt);
                    }
                }
            });

            const expectedCash = new Decimal(session.opening_float)
                .plus(cashSales)
                .plus(settlements)
                .minus(payouts);

            const orderCount = entries.filter(e => e.reference_type === 'ORDER' && e.transaction_type === 'CREDIT' && !e.account_id).length;

            results.push({
                ...session,
                metrics: {
                    opening_float: Number(session.opening_float),
                    cashSales,
                    payouts,
                    settlements,
                    expectedCash,
                    totalRevenue,
                    orderCount
                }
            });
        }

        return results;
    }

    /**
     * Get recent ledger activity for display
     */
    async getRecentLedger(restaurantId: string, limit: number = 50) {
        return await prisma.ledger_entries.findMany({
            where: { restaurant_id: restaurantId },
            orderBy: { created_at: 'desc' },
            take: limit
        });
    }

    /**
     * Get Customer Intelligence (LTV, Frequency, Aura Score)
     */
    async getCustomerIntelligence(restaurantId: string) {
        const customers = await prisma.customers.findMany({
            where: { restaurant_id: restaurantId },
            include: {
                orders: {
                    where: { status: 'CLOSED' },
                    select: { total: true, created_at: true }
                }
            }
        });


        return customers.map(c => {
            const totalSpend = c.orders.reduce((sum: number, o: any) => sum + Number(o.total), 0);
            const orderCount = c.orders.length;
            const lastOrder = c.orders.length > 0
                ? [...c.orders].sort((a, b) => b.created_at.getTime() - a.created_at.getTime())[0].created_at
                : null;

            // Simple Aura Score calculation: higher spend + higher frequency = higher score
            // Normalized to 100
            const frequencyScore = Math.min(orderCount * 8, 50);
            const spendScore = Math.min((totalSpend / 2000) * 5, 50);
            const auraScore = Math.floor(frequencyScore + spendScore);

            return {
                ...c,
                ltv: totalSpend,
                orderCount,
                last_order_at: lastOrder,
                aura_score: Math.max(auraScore, 10),
                segment: orderCount > 10 ? 'VIP' : orderCount > 3 ? 'REGULAR' : 'NEW'
            };
        });
    }

    /**
     * GENERATE FULL Z-REPORT (End of Day Summary)
     * Full audit-grade report with staff, tax, voids, velocity, and payout breakdown.
     */
    async getZReport(sessionId: string, restaurantId: string) {
        const session = await prisma.cashier_sessions.findUnique({
            where: { id: sessionId }
        });

        if (!session) throw new Error('Session not found');

        if (session.restaurant_id !== restaurantId) {
            throw new Error('Session does not belong to this restaurant');
        }

        const startTime = session.opened_at;
        const endTime = session.closed_at || new Date();

        // --- Fetch all data in parallel ---
        const [orders, ledgerEntries, payoutsData, voidedOrders, cancelledOrders, opener, closer] = await Promise.all([
            prisma.orders.findMany({
                where: {
                    restaurant_id: session.restaurant_id,
                    created_at: { gte: startTime, lte: endTime },
                    status: 'CLOSED'
                },
                include: { order_items: true, transactions: true } as any
            }),
            prisma.ledger_entries.findMany({
                where: {
                    restaurant_id: session.restaurant_id,
                    created_at: { gte: startTime, lte: endTime }
                }
            }),
            prisma.payouts.findMany({
                where: {
                    restaurant_id: session.restaurant_id,
                    created_at: { gte: startTime, lte: endTime }
                }
            }),
            prisma.orders.findMany({
                where: {
                    restaurant_id: session.restaurant_id,
                    created_at: { gte: startTime, lte: endTime },
                    status: 'VOIDED'
                },
                select: { id: true, total: true, type: true, voided_at: true, void_reason: true }
            }),
            prisma.orders.findMany({
                where: {
                    restaurant_id: session.restaurant_id,
                    created_at: { gte: startTime, lte: endTime },
                    status: 'CANCELLED'
                },
                select: { id: true, total: true, type: true, cancelled_at: true, cancellation_reason: true }
            }),
            session.opened_by ? prisma.staff.findUnique({ where: { id: session.opened_by }, select: { name: true } }) : null,
            session.closed_by ? prisma.staff.findUnique({ where: { id: session.closed_by }, select: { name: true } }) : null,
        ]);

        // --- Initialise accumulators ---
        const summary = {
            gross_sales: new Decimal(0),
            net_sales: new Decimal(0),
            total_tax: new Decimal(0),
            total_sc: new Decimal(0),
            total_delivery_fees: new Decimal(0),
            total_discounts: new Decimal(0),
            order_count: orders.length,
            avg_order_value: new Decimal(0),
        };

        const paymentMethods: Record<string, Decimal> = {};
        const orderTypes: Record<string, { count: number; revenue: Decimal }> = {};
        const categoryBreakdown: Record<string, Decimal> = {};
        const hourlyVelocity: Record<number, { count: number; revenue: Decimal }> = {};

        // --- Process closed orders ---
        orders.forEach((order: any) => {
            const total = new Decimal(order.total.toString());
            const tax = new Decimal((order.tax || 0).toString());
            const sc = new Decimal((order.service_charge || 0).toString());
            const df = new Decimal((order.delivery_fee || 0).toString());
            const disc = new Decimal((order.discount || 0).toString());

            summary.gross_sales = summary.gross_sales.plus(total);
            summary.total_tax = summary.total_tax.plus(tax);
            summary.total_sc = summary.total_sc.plus(sc);
            summary.total_delivery_fees = summary.total_delivery_fees.plus(df);
            summary.total_discounts = summary.total_discounts.plus(disc);

            // Order type breakdown
            if (!orderTypes[order.type]) orderTypes[order.type] = { count: 0, revenue: new Decimal(0) };
            orderTypes[order.type].count += 1;
            orderTypes[order.type].revenue = orderTypes[order.type].revenue.plus(total);

            // Category breakdown
            order.order_items.forEach((item: any) => {
                const cat = item.category || 'Uncategorized';
                if (!categoryBreakdown[cat]) categoryBreakdown[cat] = new Decimal(0);
                categoryBreakdown[cat] = categoryBreakdown[cat].plus(new Decimal(item.total_price.toString()));
            });

            // Payment methods
            order.transactions.forEach((t: any) => {
                const method = t.payment_method;
                if (!paymentMethods[method]) paymentMethods[method] = new Decimal(0);
                paymentMethods[method] = paymentMethods[method].plus(new Decimal(t.amount.toString()));
            });

            // Hourly velocity
            const hour = new Date(order.created_at).getHours();
            if (!hourlyVelocity[hour]) hourlyVelocity[hour] = { count: 0, revenue: new Decimal(0) };
            hourlyVelocity[hour].count += 1;
            hourlyVelocity[hour].revenue = hourlyVelocity[hour].revenue.plus(total);
        });

        // Net sales = gross - discounts
        summary.net_sales = summary.gross_sales.minus(summary.total_discounts);
        summary.avg_order_value = orders.length > 0 ? summary.gross_sales.dividedBy(orders.length) : new Decimal(0);

        // --- Cash flow ---
        const cashFlow = {
            openingBalance: session.opening_float ? session.opening_float.toNumber() : 0,
            cashSales: new Decimal(0), // Initialize cashSales here
            payouts: new Decimal(0), // Initialize payouts here
            rider_settlements: new Decimal(0), // Initialize rider_settlements here
            expectedCash: session.expected_cash ? session.expected_cash.toNumber() : 0,
            actualCash: session.actual_cash ? session.actual_cash.toNumber() : 0,
            variance: session.difference ? session.difference.toNumber() : 0,
        };

        ledgerEntries.forEach((entry: any) => {
            const amt = new Decimal(entry.amount.toString());
            if (entry.reference_type === 'PAYOUT') cashFlow.payouts = cashFlow.payouts.plus(amt);
            if (entry.reference_type === 'SETTLEMENT' && !entry.account_id) {
                if (entry.transaction_type === 'DEBIT') cashFlow.rider_settlements = cashFlow.rider_settlements.plus(amt);
                else cashFlow.rider_settlements = cashFlow.rider_settlements.minus(amt);
            }
        });

        // --- Payout categories breakdown ---
        const payoutsByCategory: Record<string, Decimal> = {};
        payoutsData.forEach((p: any) => {
            const cat = p.category;
            if (!payoutsByCategory[cat]) payoutsByCategory[cat] = new Decimal(0);
            payoutsByCategory[cat] = payoutsByCategory[cat].plus(new Decimal(p.amount.toString()));
        });

        // --- Void / Cancel summary ---
        const voidSummary = {
            count: voidedOrders.length,
            total_value: voidedOrders.reduce((s, o) => s.plus(new Decimal(o.total.toString())), new Decimal(0))
        };

        const cancelSummary = {
            count: cancelledOrders.length,
            total_value: cancelledOrders.reduce((s, o) => s.plus(new Decimal(o.total.toString())), new Decimal(0))
        };

        return {
            metadata: {
                id: session.id,
                opened_at: session.opened_at,
                closed_at: session.closed_at,
                status: session.status,
                variance: session.difference,
                opened_by: opener?.name || 'Unknown',
                closed_by: closer?.name || 'Pending',
                duration_minutes: session.closed_at
                    ? Math.round((new Date(session.closed_at).getTime() - new Date(session.opened_at).getTime()) / 60000)
                    : null,
            },
            summary,
            payment_methods: paymentMethods,
            order_types: orderTypes,
            category_breakdown: categoryBreakdown,
            cash_flow: cashFlow,
            payouts_breakdown: payoutsByCategory,
            void_summary: voidSummary,
            cancel_summary: cancelSummary,
            hourly_velocity: hourlyVelocity,
        };
    }

    /**
     * Records a manual charge to a customer's account (not necessarily linked to an order).
     */
    async recordManualCharge(data: {
        restaurantId: string;
        customerId: string;
        amount: number | Decimal;
        description?: string;
        processedBy: string;
    }, tx?: any) {
        const db = tx || prisma;
        const amount = new Decimal(data.amount.toString());

        // 1. CREDIT: Sales/Other Revenue (or whatever the offset should be for a manual charge)
        // Usually manual charges are for "Other Sales"
        await this.createLedgerEntry({
            restaurantId: data.restaurantId,
            transactionType: 'CREDIT',
            amount: amount,
            referenceType: 'ADJUSTMENT',
            description: data.description || `Manual account charge`,
            processedBy: data.processedBy
        }, db);

        // 2. DEBIT: Customer Asset (Khata)
        await this.createLedgerEntry({
            restaurantId: data.restaurantId,
            accountId: data.customerId,
            transactionType: 'DEBIT',
            amount: amount,
            referenceType: 'ADJUSTMENT',
            description: data.description || `Manual charge posted to account`,
            processedBy: data.processedBy
        }, db);

        // 3. Post to Customer Ledger
        await this.postCustomerLedger({
            restaurantId: data.restaurantId,
            customerId: data.customerId,
            amount: amount,
            entryType: 'CHARGE',
            description: data.description || `Manual account charge`,
            processedBy: data.processedBy
        }, db);
    }

    /**
     * Records a supplier bill (not necessarily linked to a PO).
     * Increases liability.
     */
    async recordSupplierBill(data: {
        restaurantId: string;
        supplierId: string;
        amount: number | Decimal;
        description?: string;
        processedBy: string;
        referenceId?: string;
    }, tx?: any) {
        const db = tx || prisma;
        const amount = new Decimal(data.amount.toString());

        // 1. DEBIT: Expense (Increase Cost)
        await this.createLedgerEntry({
            restaurantId: data.restaurantId,
            transactionType: 'DEBIT',
            amount: amount,
            referenceType: 'ADJUSTMENT',
            description: data.description || `Supplier bill received`,
            processedBy: data.processedBy
        }, db);

        // 2. CREDIT: Supplier Liability (Liability Up)
        await this.createLedgerEntry({
            restaurantId: data.restaurantId,
            accountId: data.supplierId,
            transactionType: 'CREDIT',
            amount: amount,
            referenceType: 'ADJUSTMENT',
            description: data.description || `Outstanding bill posted to ledger`,
            processedBy: data.processedBy
        }, db);

        // 3. Post to Supplier Ledger
        await this.postSupplierLedger({
            restaurantId: data.restaurantId,
            supplierId: data.supplierId,
            amount: amount,
            entryType: 'BILL',
            description: data.description || `Supplier bill received`,
            processedBy: data.processedBy
        }, db);

        // 4. Double-Entry Journal
        try {
            await journalEntryService.recordSupplierBillJournal({
                restaurantId: data.restaurantId,
                supplierId: data.supplierId,
                amount: amount,
                billId: data.referenceId || `bill-${Date.now()}`,
                description: data.description || 'Supplier bill',
                processedBy: data.processedBy
            }, db);
        } catch (jeErr) {
            console.error('[JE] recordSupplierBillJournal failed:', jeErr);
        }
    }

    /**
     * Export Ledger to CSV
     * Accepts optional date filters: { date, startDate, endDate }
     * Falls back to the most recent 1000 entries if no filter supplied.
     */
    async exportLedgerToCSV(restaurantId: string, filters: {
        date?: string;
        startDate?: string;
        endDate?: string;
        limit?: number;
    } = {}) {
        const { date, startDate, endDate, limit = 1000 } = filters;

        // Fetch timezone for formatting
        const restaurant = await prisma.restaurants.findUnique({
            where: { id: restaurantId },
            select: { timezone: true }
        });
        const tz = restaurant?.timezone || 'Asia/Karachi';

        let dateFilter: any = {};
        if (startDate && endDate) {
            const { start } = await toUTCRange(restaurantId, startDate);
            const { end }   = await toUTCRange(restaurantId, endDate);
            dateFilter = { gte: start, lte: end };
        } else if (date) {
            const { start, end } = await toUTCRange(restaurantId, date);
            dateFilter = { gte: start, lte: end };
        }

        const lines = await prisma.journal_entry_lines.findMany({
            where: {
                chart_of_accounts: { restaurant_id: restaurantId },
                ...(Object.keys(dateFilter).length > 0 ? { journal_entries: { date: dateFilter } } : {})
            },
            include: {
                journal_entries: {
                    select: { reference_type: true, description: true, date: true, created_at: true }
                },
                chart_of_accounts: { select: { code: true, name: true } }
            },
            orderBy: [{ journal_entries: { date: 'desc' } }, { id: 'asc' }],
            take: limit
        });

        const headers = ['Date', 'Time', 'Account Code', 'Account Name', 'Description', 'Reference', 'Debit', 'Credit', 'Amount', 'Type'];
        const rows = lines.map(l => {
            const entryDate = (l.journal_entries as any)?.date || (l.journal_entries as any)?.created_at;
            const localDate = new Date(entryDate).toLocaleString('en-US', { timeZone: tz });
            const [d, t] = localDate.split(', ');
            
            return [
                d?.replace(/,/g, ''),
                t?.replace(/,/g, ''),
                (l.chart_of_accounts as any)?.code,
                `"${(l.chart_of_accounts as any)?.name?.replace(/"/g, '""')}"`,
                `"${(l.description || (l.journal_entries as any)?.description || '').replace(/"/g, '""')}"`,
                (l.journal_entries as any)?.reference_type,
                l.debit,
                l.credit,
                Math.abs(Number(l.debit) - Number(l.credit)),
                Number(l.debit) > 0 ? 'DEBIT' : 'CREDIT'
            ].join(',');
        });

        return [headers.join(','), ...rows].join('\n');
    }

    /**
     * Approves a provisional ledger entry and posts it to the General Ledger.
     */
    async approveLedgerEntry(entryId: string, type: 'CUSTOMER' | 'SUPPLIER', staffId: string) {
        const { journalEntryService } = await import('./JournalEntryService');
        return await prisma.$transaction(async (tx) => {
            if (type === 'CUSTOMER') {
                const entry = await tx.customer_ledgers.findUnique({
                    where: { id: entryId },
                    include: { customers: true }
                });

                if (!entry || entry.entry_status !== 'provisional') {
                    throw new Error('Entry not found or already approved');
                }

                // 1. Update Status
                const updated = await tx.customer_ledgers.update({
                    where: { id: entryId },
                    data: {
                        entry_status: 'approved' as any,
                        reviewed_by: staffId,
                        reviewed_at: new Date()
                    }
                });

                // 2. Post to General Ledger
                await journalEntryService.recordCustomerPaymentJournal({
                    restaurantId: entry.restaurant_id,
                    customerId: entry.customer_id,
                    amount: entry.amount,
                    paymentMethod: 'CASH', // Default for cashier receipts
                    processedBy: staffId,
                    referenceId: entryId
                }, tx);

                return updated;
            } else {
                const entry = await tx.supplier_ledgers.findUnique({
                    where: { id: entryId }
                });

                if (!entry || entry.entry_status !== 'provisional') {
                    throw new Error('Entry not found or already approved');
                }

                // 1. Update Status
                const updated = await tx.supplier_ledgers.update({
                    where: { id: entryId },
                    data: {
                        entry_status: 'approved' as any,
                        reviewed_by: staffId,
                        reviewed_at: new Date()
                    }
                });

                // 2. Post to General Ledger
                await this.recordSupplierJournalDirectly({
                    restaurantId: entry.restaurant_id,
                    supplierId: entry.supplier_id,
                    amount: entry.amount,
                    notes: entry.description,
                    processedBy: staffId,
                    referenceId: entryId
                }, tx);

                return updated;
            }
        });
    }

    /**
     * Helper to post supplier journal entries without double-posting the ledger.
     */
    private async recordSupplierJournalDirectly(data: any, tx: any) {
        const amount = new Decimal(data.amount.toString());
        // CREDIT: Cash (1000)
        await this.createLedgerEntry({
            restaurantId: data.restaurantId,
            transactionType: 'CREDIT',
            amount: amount,
            referenceType: 'PAYOUT',
            referenceId: data.referenceId,
            description: `Supplier payment (Approved): ${data.notes}`,
            processedBy: data.processedBy
        }, tx);

        // DEBIT: Accounts Payable (supplier account)
        await this.createLedgerEntry({
            restaurantId: data.restaurantId,
            accountId: data.supplierId,
            transactionType: 'DEBIT',
            amount: amount,
            referenceType: 'PAYOUT',
            referenceId: data.referenceId,
            description: `Supplier payable reduced (Approved): ${data.notes}`,
            processedBy: data.processedBy
        }, tx);
    }
}


