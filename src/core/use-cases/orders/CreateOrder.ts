import { OrderRepository } from '@/data/repositories/OrderRepository';
import { CustomerRepository } from '@/data/repositories/CustomerRepository';
import { TableRepository } from '@/data/repositories/TableRepository';
import { ProductRepository } from '@/data/repositories/ProductRepository';
import { PackageRepository } from '@/data/repositories/PackageRepository';
import { OrderService } from '@/core/services/orders/OrderService';
import { OrderCalculation } from '@/core/services/orders/OrderCalculation';
import { PricingService } from '@/core/services/pricing/PricingService';
import { StockValidationService } from '@/core/services/inventory/StockValidationService';
import { CreateOrderDTO } from '@/models/dtos/CreateOrderDTO';
import { AppError } from '@/lib/errors/AppError';

/**
 * CreateOrder Use Case
 * Orchestrates the entire order creation flow
 * 
 * Supports two modes:
 * 1. Standalone orders: Traditional direct-payment orders (no session)
 * 2. Session-based orders: Tab orders linked to an order session
 * 
 * For session-based orders:
 * - Order is linked to session via session_id
 * - Database triggers automatically update session totals
 * - Table assignment is handled by the session (not individual orders)
 * - Orders start in DRAFT status and are confirmed separately
 */
export class CreateOrder {
  /**
   * Execute order creation
   * 
   * @param dto - Order data transfer object
   * @param cashierId - ID of the cashier creating the order
   * @returns Created order with full details
   * @throws AppError if validation fails or creation errors occur
   */
  static async execute(dto: CreateOrderDTO, cashierId: string) {
    try {
      // Debug: Log incoming order data
      console.log('🔍 [CreateOrder] Received DTO:', {
        session_id: dto.session_id,
        table_id: dto.table_id,
        customer_id: dto.customer_id,
        status: dto.status || 'PENDING (default)',
        items_count: dto.items?.length,
        payment_method: dto.payment_method
      });
      // Step 1: Validate order
      const validation = OrderService.validateOrder(dto);
      if (!validation.isValid) {
        throw new AppError(`Validation failed: ${validation.errors.join(', ')}`, 400);
      }

      // Steps 1.5-4: the stock check, customer, table, products, packages and
      // happy hours are independent reads. Load them in parallel, one query
      // each, instead of several sequential queries per item.
      // Stock is validated for products only; packages are checked on confirm.
      const productItems = dto.items.filter((item: any) => item.product_id && !item.package_id);
      const productIds = productItems.map((item: any) => item.product_id);
      const packageIds = dto.items
        .filter((item: any) => item.package_id)
        .map((item: any) => item.package_id);

      const [stockValidation, customer, table, products, packages, happyHours] = await Promise.all([
        productItems.length > 0
          ? StockValidationService.validateOrderStock(
              productItems.map((item: any) => ({
                product_id: item.product_id,
                quantity: item.quantity,
                item_name: item.name || undefined,
              }))
            )
          : Promise.resolve(null),
        this.loadCustomer(dto.customer_id),
        this.loadTable(dto.table_id),
        ProductRepository.getByIds(productIds),
        PackageRepository.getByIds(packageIds),
        productIds.length > 0 ? PricingService.getActiveHappyHourPricing() : Promise.resolve([]),
      ]);

      // Block order creation if stock validation fails (drinks without stock)
      if (stockValidation && !stockValidation.valid) {
        const unavailableList = stockValidation.unavailableItems
          .map(item => `${item.productName} (requested: ${item.requested}, available: ${item.available})`)
          .join(', ');

        console.error('❌ [CreateOrder] Insufficient stock for items:', unavailableList);
        throw new AppError(
          `Insufficient stock: ${unavailableList}`,
          400
        );
      }

      // Customer and table are optional: an unknown ID is dropped, not an error
      if (dto.customer_id && !customer) {
        dto.customer_id = undefined;
      }
      if (dto.table_id && !table) {
        dto.table_id = undefined;
      }

      const processedItems = await this.processOrderItems(
        dto.items,
        customer,
        new Map(products.map((product: any) => [product.id, product])),
        new Map(packages.map((pkg: any) => [pkg.id, pkg])),
        happyHours
      );

      // Step 5: Calculate order totals
      const calculations = this.calculateOrderTotals(
        processedItems,
        dto.discount_amount,
        dto.discount_type
      );

      // Step 6: Prepare order data
      const orderData = {
        session_id: dto.session_id || null,
        customer_id: dto.customer_id || null,
        cashier_id: cashierId,
        table_id: dto.table_id || null,
        status: dto.status || null, // Allow passing status (e.g., DRAFT for tab orders)
        subtotal: calculations.subtotal,
        discount_amount: calculations.discountAmount,
        tax_amount: calculations.taxAmount,
        total_amount: calculations.totalAmount,
        payment_method: dto.payment_method || null,
        amount_tendered: dto.amount_tendered || null,
        change_amount: dto.change_amount || null,
        order_notes: dto.notes || null,
        applied_event_offer_id: dto.event_offer_id || null,
      };

      // Step 7: Create order
      const order = await OrderRepository.create(orderData, processedItems);

      // Steps 8-9: table assignment and customer stats are independent.
      // Table assignment is only for standalone orders (sessions own their
      // table) and is non-fatal; customer stats errors still fail as before.
      await Promise.all([
        dto.table_id && !dto.session_id
          ? TableRepository.assignOrder(dto.table_id, order.id).catch((tableError) => {
              console.error('⚠️ [CreateOrder] Table assignment error (non-fatal):', tableError);
            })
          : Promise.resolve(),
        customer
          ? CustomerRepository.updateVisitInfo(customer.id, calculations.totalAmount)
          : Promise.resolve(),
      ]);

      // Step 10: Return created order with details
      // Note: Kitchen routing happens when order is COMPLETED (payment received), not on creation
      console.log(`🔍 [CreateOrder] Fetching full order details...`);
      const fullOrder = await OrderRepository.getById(order.id);
      
      console.log(`✅ [CreateOrder] Order created successfully:`, {
        order_id: fullOrder?.id,
        order_number: fullOrder?.order_number,
        session_id: fullOrder?.session_id || 'N/A',
        status: fullOrder?.status,
        order_items_count: fullOrder?.order_items?.length || 0
      });
      
      if (dto.session_id) {
        console.log(`🔗 [CreateOrder] Order linked to session: ${dto.session_id}`);
        console.log(`ℹ️  [CreateOrder] Session totals will be auto-updated by database trigger`);
      }
      
      console.log(`ℹ️  [CreateOrder] Kitchen routing will occur when order is marked as COMPLETED or CONFIRMED`);

      return fullOrder;
    } catch (error) {
      console.error('Create order error:', error);
      throw error instanceof AppError ? error : new AppError('Failed to create order', 500);
    }
  }

  /**
   * Load the order's customer, or null if not provided/not found/failed
   * (customer is optional for orders).
   */
  private static async loadCustomer(customerId?: string) {
    if (!customerId) return null;
    try {
      return (await CustomerRepository.getById(customerId)) || null;
    } catch (error) {
      console.error('Error fetching customer:', error);
      return null;
    }
  }

  /**
   * Load the order's table, or null if not provided/not found/failed
   * (table is optional for orders).
   */
  private static async loadTable(tableId?: string) {
    if (!tableId) return null;
    try {
      // Use supabaseAdmin to bypass RLS when validating table
      const { supabaseAdmin } = await import('@/data/supabase/server-client');
      return (await TableRepository.getById(tableId, supabaseAdmin)) || null;
    } catch (error) {
      console.error('❌ [CreateOrder] Error fetching table:', error);
      return null;
    }
  }

  /**
   * Process order items with pricing logic
   * Handles both products and packages, using products, packages and happy
   * hours already loaded for the whole order (no queries per item).
   */
  private static async processOrderItems(
    items: any[],
    customer: any,
    productsById: Map<string, any>,
    packagesById: Map<string, any>,
    happyHours: any[]
  ) {
    const processedItems = [];

    for (const item of items) {
      // Check if this is a package or a product
      if (item.package_id) {
        const pkg = packagesById.get(item.package_id);
        if (!pkg) {
          throw new AppError(`Package ${item.package_id} not found`, 404);
        }

        // Determine package price based on customer tier
        const isVIP = customer && customer.tier && customer.tier !== 'regular';
        const unitPrice = isVIP && pkg.vip_price ? pkg.vip_price : pkg.base_price;

        processedItems.push({
          product_id: null,
          package_id: item.package_id,
          item_name: pkg.name,
          quantity: item.quantity || 1,
          unit_price: unitPrice,
          subtotal: unitPrice * (item.quantity || 1),
          discount_amount: item.discount_amount || 0,
          total: OrderCalculation.calculateOrderItemTotal(
            item.quantity || 1,
            unitPrice,
            item.discount_amount || 0
          ),
          is_vip_price: isVIP && pkg.vip_price ? true : false,
          is_complimentary: item.is_complimentary || false,
          notes: item.notes || null,
        });
      } else if (item.product_id) {
        const product = productsById.get(item.product_id);
        if (!product) {
          throw new AppError(`Product ${item.product_id} not found`, 404);
        }

        // Get pricing (happy hours were loaded once for the whole order)
        const pricing = await PricingService.getProductPrice(
          product,
          customer,
          item.quantity,
          happyHours
        );

        processedItems.push({
          product_id: item.product_id,
          package_id: null,
          item_name: product.name,
          quantity: item.quantity,
          unit_price: pricing.unitPrice,
          subtotal: pricing.unitPrice * item.quantity,
          discount_amount: item.discount_amount || 0,
          total: OrderCalculation.calculateOrderItemTotal(
            item.quantity,
            pricing.unitPrice,
            item.discount_amount || 0
          ),
          is_vip_price: pricing.isVIPPrice,
          is_complimentary: item.is_complimentary || false,
          notes: item.notes || null,
        });
      } else {
        throw new AppError('Order item must have either product_id or package_id', 400);
      }
    }

    return processedItems;
  }

  /**
   * Calculate order totals
   */
  private static calculateOrderTotals(
    items: any[],
    discountAmount?: number,
    discountType?: 'percentage' | 'fixed_amount'
  ) {
    // Calculate subtotal from items
    const subtotal = OrderCalculation.calculateSubtotal(items);

    // Apply order-level discount if provided
    let finalDiscountAmount = 0;
    let discountedSubtotal = subtotal;

    if (discountAmount && discountAmount > 0 && discountType) {
      const discountResult = OrderCalculation.applyDiscount(
        subtotal,
        discountType,
        discountAmount
      );
      finalDiscountAmount = discountResult.discountAmount;
      discountedSubtotal = discountResult.discountedAmount;
    }

    // Calculate tax
    const taxAmount = OrderCalculation.calculateTax(discountedSubtotal);

    // Calculate total
    const totalAmount = OrderCalculation.calculateTotal(
      subtotal,
      finalDiscountAmount,
      taxAmount
    );

    return {
      subtotal,
      discountAmount: finalDiscountAmount,
      taxAmount,
      totalAmount,
    };
  }
}
