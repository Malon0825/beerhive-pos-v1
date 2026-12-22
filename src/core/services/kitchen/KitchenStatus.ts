import { KitchenOrderRepository } from '@/data/repositories/KitchenOrderRepository';
import { KitchenOrderStatus } from '@/models/enums/KitchenOrderStatus';
import { UpdateKitchenOrderStatusInput } from '@/models/entities/KitchenOrder';
import { AppError } from '@/lib/errors/AppError';

/**
 * KitchenStatus Service
 * Manages kitchen order status transitions
 */
export class KitchenStatus {
  /**
   * Update kitchen order status
   */
  static async updateStatus(
    kitchenOrderId: string,
    status: KitchenOrderStatus,
    userId?: string,
    notes?: string
  ): Promise<any> {
    try {
      const statusUpdate: UpdateKitchenOrderStatusInput = {
        status,
        preparation_notes: notes,
      };

      return await KitchenOrderRepository.updateStatus(
        kitchenOrderId,
        statusUpdate,
        userId
      );
    } catch (error) {
      console.error('Error updating kitchen order status:', error);
      throw error instanceof AppError ? error : new AppError('Failed to update status', 500);
    }
  }

  /**
   * Move an order to its next status with one conditional update.
   *
   * Happy path: a single database call. Only if the update did not apply is
   * the current status read, to tell why:
   * - already at the target status (another device got there first): success,
   *   the existing row is returned and its timestamps are not overwritten;
   * - missing: 404;
   * - any other status: 400, as before.
   */
  private static async transition(
    kitchenOrderId: string,
    fromStatus: KitchenOrderStatus,
    toStatus: KitchenOrderStatus,
    action: string,
    options: { assignedTo?: string; preparationNotes?: string } = {}
  ): Promise<any> {
    try {
      const updated = await KitchenOrderRepository.transitionStatus(
        kitchenOrderId,
        fromStatus,
        toStatus,
        options
      );
      if (updated) return updated;

      const current = await KitchenOrderRepository.getRowById(kitchenOrderId);
      if (!current) {
        throw new AppError('Kitchen order not found', 404);
      }
      if (current.status === toStatus) {
        return current;
      }
      throw new AppError(`Cannot ${action}. Current status is ${current.status}`, 400);
    } catch (error) {
      console.error(`Error trying to ${action}:`, error);
      throw error instanceof AppError ? error : new AppError(`Failed to ${action}`, 500);
    }
  }

  /**
   * Mark order as preparing (from PENDING)
   */
  static async markPreparing(kitchenOrderId: string, userId?: string): Promise<any> {
    return this.transition(
      kitchenOrderId,
      KitchenOrderStatus.PENDING,
      KitchenOrderStatus.PREPARING,
      'start preparing',
      { assignedTo: userId }
    );
  }

  /**
   * Mark order as ready (from PREPARING)
   */
  static async markReady(kitchenOrderId: string, notes?: string): Promise<any> {
    return this.transition(
      kitchenOrderId,
      KitchenOrderStatus.PREPARING,
      KitchenOrderStatus.READY,
      'mark as ready',
      { preparationNotes: notes }
    );
  }

  /**
   * Mark order as served (from READY)
   */
  static async markServed(kitchenOrderId: string): Promise<any> {
    return this.transition(
      kitchenOrderId,
      KitchenOrderStatus.READY,
      KitchenOrderStatus.SERVED,
      'mark as served'
    );
  }

  /**
   * Clear a station's board (see KitchenOrderRepository.clearBoard)
   */
  static async clearBoard(
    destination: 'kitchen' | 'bartender',
    ids: string[]
  ): Promise<{ completedIds: string[]; removedIds: string[] }> {
    try {
      return await KitchenOrderRepository.clearBoard(destination, ids);
    } catch (error) {
      console.error('Error clearing board:', error);
      throw error instanceof AppError ? error : new AppError('Failed to clear board', 500);
    }
  }

  /**
   * Get all kitchen orders for kitchen station
   */
  static async getKitchenOrders(): Promise<any[]> {
    try {
      return await KitchenOrderRepository.getActive('kitchen');
    } catch (error) {
      console.error('Error fetching kitchen orders:', error);
      throw error instanceof AppError ? error : new AppError('Failed to fetch kitchen orders', 500);
    }
  }

  /**
   * Get all orders for bartender station
   */
  static async getBartenderOrders(): Promise<any[]> {
    try {
      return await KitchenOrderRepository.getActive('bartender');
    } catch (error) {
      console.error('Error fetching bartender orders:', error);
      throw error instanceof AppError ? error : new AppError('Failed to fetch bartender orders', 500);
    }
  }

  /**
   * Get order preparation time stats
   */
  static async getPreparationStats(kitchenOrderId: string): Promise<{
    totalTime: number | null;
    preparingTime: number | null;
    waitingTime: number | null;
  }> {
    try {
      const order = await KitchenOrderRepository.getById(kitchenOrderId);
      
      if (!order) {
        throw new AppError('Kitchen order not found', 404);
      }

      const sentAt = new Date(order.sent_at);
      const startedAt = order.started_at ? new Date(order.started_at) : null;
      const readyAt = order.ready_at ? new Date(order.ready_at) : null;
      const servedAt = order.served_at ? new Date(order.served_at) : null;

      // Calculate times in minutes
      const totalTime = servedAt 
        ? Math.round((servedAt.getTime() - sentAt.getTime()) / 60000)
        : null;

      const preparingTime = startedAt && readyAt
        ? Math.round((readyAt.getTime() - startedAt.getTime()) / 60000)
        : null;

      const waitingTime = readyAt && servedAt
        ? Math.round((servedAt.getTime() - readyAt.getTime()) / 60000)
        : null;

      return {
        totalTime,
        preparingTime,
        waitingTime,
      };
    } catch (error) {
      console.error('Error calculating preparation stats:', error);
      throw error instanceof AppError ? error : new AppError('Failed to calculate stats', 500);
    }
  }

  /**
   * Validate status transition
   */
  private static isValidTransition(
    currentStatus: KitchenOrderStatus,
    newStatus: KitchenOrderStatus
  ): boolean {
    const validTransitions: Record<KitchenOrderStatus, KitchenOrderStatus[]> = {
      [KitchenOrderStatus.PENDING]: [KitchenOrderStatus.PREPARING],
      [KitchenOrderStatus.PREPARING]: [KitchenOrderStatus.READY],
      [KitchenOrderStatus.READY]: [KitchenOrderStatus.SERVED],
      [KitchenOrderStatus.SERVED]: [], // Terminal state
    };

    return validTransitions[currentStatus]?.includes(newStatus) || false;
  }
}
