'use client';

import { useState, useEffect, useCallback } from 'react';
import { supabase } from '@/data/supabase/client';
import { KitchenOrderStatus } from '@/models/enums/KitchenOrderStatus';
import { KitchenOrderWithRelations } from '@/models/types/KitchenOrderWithRelations';
import { OrderCard } from '../kitchen/OrderCard';
import { useToast } from '@/lib/hooks/useToast';
import { useCoalescedRefresh } from '@/lib/hooks/useCoalescedRefresh';
import { useStationNotification } from '@/lib/hooks/useStationNotification';
import { useOrderAcknowledgment } from '@/lib/hooks/useOrderAcknowledgment';
import { useOrderAgeAlert } from '@/lib/hooks/useOrderAgeAlert';
import { AudioEnablePrompt } from '@/components/station/AudioEnablePrompt';
import { OrderAgeAlert } from '@/components/station/OrderAgeAlert';
import { Clock, Volume2, VolumeX, Trash2, RefreshCw, Eraser } from 'lucide-react';
import { useClearBoard } from '@/lib/hooks/useClearBoard';
import { ConfirmDialog } from '@/views/shared/ui/confirm-dialog';

/**
 * BartenderDisplay Component
 * Main bartender display interface for managing beverage orders with realtime updates
 * Optimized for phone and tablet screens with responsive layout
 * 
 * Features:
 * - Realtime order updates via Supabase subscriptions with DB-level filtering
 * - Status filtering (all, pending, preparing, ready)
 * - Robust notification system (sound repeats 3x, visual alerts, auto re-alert)
 * - Order acknowledgment tracking with escalation for missed orders
 * - Visual age alerts (warning at 5 min, critical at 10 min)
 * - Manual refresh capability
 * - Automatic status change handling
 * - Responsive layout for phone (single column) and tablet (2 columns) screens
 */
export function BartenderDisplay() {
  const [orders, setOrders] = useState<KitchenOrderWithRelations[]>([]);
  const [isLoading, setIsLoading] = useState(true);
  const [isRefreshing, setIsRefreshing] = useState(false);
  const [isClearingCancelled, setIsClearingCancelled] = useState(false);
  const [filter, setFilter] = useState<'all' | KitchenOrderStatus>('all');
  const [error, setError] = useState<string | null>(null);
  const { toast } = useToast();
  
  // Station notification hook for sound and vibration (plays 3x at max volume)
  const { playNotification, showBrowserNotification, isMuted, toggleMute } = useStationNotification({
    soundFile: '/sounds/bartender-alert.mp3', // Bartender-specific sound
    vibrationPattern: [250, 100, 250], // Slightly different pattern for bartender
  });

  // Order acknowledgment tracking for re-alerts
  const { addNewOrder, acknowledgeOrder, removeOrder } = useOrderAcknowledgment({
    repeatInterval: 30, // Re-alert every 30 seconds
    maxRepeats: 5, // Up to 5 re-alerts
    onRepeatAlert: (orderId, count) => {
      console.log(`🍹 Re-alerting for drink order ${orderId} (${count} times)`);
      playNotification('urgent', 2); // Play 2x for re-alerts
      toast({ 
        title: 'Pending Order!', 
        description: `Drink order ${orderId.slice(0, 8)} still pending`, 
        variant: 'destructive' 
      });
    }
  });

  // Age alert monitoring for visual escalation
  const pendingOrders = orders.filter(o => o.status === KitchenOrderStatus.PENDING);
  const ageStatus = useOrderAgeAlert(pendingOrders, {
    warningThresholdMinutes: 5,
    criticalThresholdMinutes: 10,
  });

  /**
   * Fetch bartender orders from API
   */
  const fetchOrders = useCallback(async (showRefreshIndicator = false) => {
    try {
      if (showRefreshIndicator) setIsRefreshing(true);
      
      const response = await fetch('/api/kitchen/orders?destination=bartender');
      const data = await response.json();
      
      if (data.success) {
        setOrders(data.data);
        setError(null);
      } else {
        setError(data.error || 'Failed to fetch orders');
        toast({ title: 'Error', description: 'Failed to load orders', variant: 'destructive' });
      }
    } catch (err) {
      console.error('Error fetching bartender orders:', err);
      setError('Failed to load orders');
      toast({ title: 'Error', description: 'Network error while loading orders', variant: 'destructive' });
    } finally {
      setIsLoading(false);
      if (showRefreshIndicator) setIsRefreshing(false);
    }
  }, [toast]);

  const scheduleOrdersRefresh = useCoalescedRefresh(fetchOrders);

  // Clear All: clears the items visible when it was tapped, then refreshes
  const handleBoardCleared = useCallback(async (clearedIds: string[]) => {
    clearedIds.forEach((id) => removeOrder(id)); // stop re-alerts for cleared items
    await fetchOrders();
  }, [fetchOrders, removeOrder]);
  const clearBoard = useClearBoard({ destination: 'bartender', onCleared: handleBoardCleared });
  const requestClearAll = () => clearBoard.requestClearAll(orders.map((order) => order.id));

  /**
   * Handle status change for a bartender order
   */
  const handleStatusChange = async (orderId: string, status: KitchenOrderStatus) => {
    // Acknowledge order when staff interacts with it
    acknowledgeOrder(orderId);

    try {
      const response = await fetch(`/api/kitchen/orders/${orderId}/status`, {
        method: 'PATCH',
        headers: {
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({ status }),
      });

      const data = await response.json();
      
      if (data.success) {
        toast({ title: 'Success', description: `Order status updated to ${status}` });
        
        // Remove from tracking when completed/cancelled
        if (status === KitchenOrderStatus.READY || status === KitchenOrderStatus.CANCELLED) {
          removeOrder(orderId);
        }
      } else {
        toast({ title: 'Error', description: `Failed to update status: ${data.error}`, variant: 'destructive' });
      }
    } catch (err) {
      console.error('Error updating status:', err);
      toast({ title: 'Error', description: 'Failed to update order status', variant: 'destructive' });
    }
  };

  /**
   * Handle remove cancelled order
   */
  const handleRemoveOrder = async (orderId: string) => {
    try {
      const response = await fetch(`/api/kitchen/orders/${orderId}/delete`, {
        method: 'DELETE',
      });

      const data = await response.json();
      
      if (data.success) {
        toast({ title: 'Success', description: 'Cancelled order removed' });
        // Refresh orders to update UI
        await fetchOrders();
      } else {
        toast({ title: 'Error', description: `Failed to remove order: ${data.error}`, variant: 'destructive' });
      }
    } catch (err) {
      console.error('Error removing order:', err);
      toast({ title: 'Error', description: 'Failed to remove order', variant: 'destructive' });
    }
  };

  /**
   * Setup realtime subscription for bartender orders
   */
  useEffect(() => {
    // Initial fetch
    fetchOrders();

    // Create realtime subscription with DB-level filtering for bartender only
    const channel = supabase
      .channel('bartender-orders-realtime')
      .on(
        'postgres_changes',
        {
          event: '*',
          schema: 'public',
          table: 'kitchen_orders',
          filter: 'destination=eq.bartender', // 🎯 Filter at database level
        },
        async (payload) => {
          console.log('Bartender: Kitchen order update:', payload);
          
          // Combine item events into one refresh without suppressing alerts.
          scheduleOrdersRefresh();
          
          // Show robust notification for new orders
          if (payload.eventType === 'INSERT') {
            const orderId = (payload.new as any)?.id;
            
            // Track new order for acknowledgment
            if (orderId) {
              addNewOrder(orderId);
            }

            // Play sound 3x at max volume + vibration
            playNotification('newOrder', 3);
            
            // Show browser notification (works even when tab is not focused)
            await showBrowserNotification(
              'New Beverage Order! 🍹',
              'A new drink order has been received at the bartender station'
            );
            
            // Show toast notification
            toast({ 
              title: 'New Order!', 
              description: 'New beverage order received' 
            });
          }

          // Remove from tracking when order is deleted
          if (payload.eventType === 'DELETE') {
            const orderId = (payload.old as any)?.id;
            if (orderId) {
              removeOrder(orderId);
            }
          }
        }
      )
      .subscribe((status) => {
        console.log('Bartender orders subscription status:', status);
      });

    // Cleanup subscription on unmount
    return () => {
      supabase.removeChannel(channel);
    };
  }, [fetchOrders, toast, scheduleOrdersRefresh]);

  /**
   * Handle clear all cancelled orders
   */
  const handleClearCancelled = async () => {
    try {
      setIsClearingCancelled(true);
      
      const response = await fetch('/api/kitchen/orders/clear-cancelled?destination=bartender', {
        method: 'DELETE',
      });

      const data = await response.json();
      
      if (data.success) {
        toast({ 
          title: 'Success', 
          description: `Cleared ${data.count} cancelled order(s)` 
        });
        // Refresh orders
        await fetchOrders();
      } else {
        toast({ 
          title: 'Error', 
          description: `Failed to clear cancelled orders: ${data.error}`, 
          variant: 'destructive' 
        });
      }
    } catch (err) {
      console.error('Error clearing cancelled orders:', err);
      toast({ 
        title: 'Error', 
        description: 'Failed to clear cancelled orders', 
        variant: 'destructive' 
      });
    } finally {
      setIsClearingCancelled(false);
    }
  };

  // Filter orders
  const filteredOrders = filter === 'all' 
    ? orders 
    : orders.filter(order => order.status === filter);

  /**
   * Group orders by table for better organization
   */
  const ordersByTable = filteredOrders.reduce((acc, order) => {
    const tableKey = order.order?.table?.table_number || 'Takeout';
    if (!acc[tableKey]) {
      acc[tableKey] = [];
    }
    acc[tableKey].push(order);
    return acc;
  }, {} as Record<string, KitchenOrderWithRelations[]>);

  // Group orders by status for count display (pendingOrders already declared at top)
  const preparingOrders = orders.filter(o => o.status === KitchenOrderStatus.PREPARING);
  const cancelledOrders = orders.filter(o => o.status === KitchenOrderStatus.CANCELLED);

  if (isLoading) {
    return (
      <div className="flex items-center justify-center h-screen">
        <div className="text-center">
          <div className="animate-spin rounded-full h-16 w-16 border-b-2 border-purple-600 mx-auto mb-4"></div>
          <p className="text-gray-600">Loading bartender orders...</p>
        </div>
      </div>
    );
  }

  if (error) {
    return (
      <div className="flex items-center justify-center h-screen">
        <div className="text-center text-red-600">
          <p className="text-xl font-semibold mb-2">Error</p>
          <p>{error}</p>
          <button 
            onClick={() => fetchOrders(false)}
            className="mt-4 bg-purple-600 text-white px-4 py-2 rounded hover:bg-purple-700"
          >
            Retry
          </button>
        </div>
      </div>
    );
  }

  /**
   * Handle manual refresh
   */
  const handleRefresh = () => {
    fetchOrders(true);
  };

  return (
    <div className="min-h-screen bg-gradient-to-br from-purple-50 to-blue-50">
      {/* Audio Enable Prompt (one-time setup) */}
      <AudioEnablePrompt />

      <ConfirmDialog
        open={clearBoard.isConfirmOpen}
        onOpenChange={clearBoard.setConfirmOpen}
        title="Clear the bar board?"
        description={`This clears all ${clearBoard.confirmCount} item(s) on the board. Pending and in-progress items are marked as done; cancelled items are removed. Orders that arrive after you tap Clear All stay on the board.`}
        confirmText="Clear All"
        variant="destructive"
        onConfirm={clearBoard.confirmClearAll}
        loading={clearBoard.isClearing}
      />

      {/* Age Alert Banner (warning/critical orders) */}
      <OrderAgeAlert ageStatus={ageStatus} stationName="Bartender" />
      {/* Header - Responsive Layout */}
      <div className="bg-white shadow-md p-2 sm:p-4 sticky top-0 z-10">
        {/* Mobile Layout */}
        <div className="flex flex-col gap-3 md:hidden">
          <div className="flex justify-between items-center">
            <div>
              <h1 className="text-lg font-bold text-purple-800">Bartender Station</h1>
              <p className="text-xs text-gray-600">
                {new Date().toLocaleTimeString('en-US', {
                  hour: '2-digit',
                  minute: '2-digit'
                })}
              </p>
            </div>
            <div className="flex items-center gap-2">
              <button
                onClick={toggleMute}
                className="bg-gray-200 text-gray-700 px-2 py-2 rounded hover:bg-gray-300 transition flex items-center"
                title={isMuted ? 'Unmute notifications' : 'Mute notifications'}
              >
                {isMuted ? (
                  <VolumeX className="h-4 w-4" />
                ) : (
                  <Volume2 className="h-4 w-4" />
                )}
              </button>
              <button
                onClick={handleClearCancelled}
                disabled={isClearingCancelled || cancelledOrders.length === 0}
                className="bg-red-600 text-white px-2 py-2 rounded hover:bg-red-700 transition disabled:opacity-50 flex items-center"
                title="Clear all cancelled orders"
              >
                <Trash2 className={`h-4 w-4 ${isClearingCancelled ? 'animate-pulse' : ''}`} />
              </button>
              <button
                onClick={requestClearAll}
                disabled={clearBoard.isClearing || orders.length === 0}
                className="bg-gray-700 text-white px-2 py-2 rounded hover:bg-gray-800 transition disabled:opacity-50 flex items-center gap-1"
                title="Clear all items from the board"
              >
                <Eraser className={`h-4 w-4 ${clearBoard.isClearing ? 'animate-pulse' : ''}`} />
                <span className="text-sm whitespace-nowrap">Clear All</span>
              </button>
              <button
                onClick={handleRefresh}
                disabled={isRefreshing}
                className="bg-purple-600 text-white px-3 py-2 rounded hover:bg-purple-700 transition disabled:opacity-50 flex items-center gap-1"
              >
                <RefreshCw className={`h-4 w-4 ${isRefreshing ? 'animate-spin' : ''}`} />
                <span className="text-sm">Refresh</span>
              </button>
            </div>
          </div>
          
          {/* Status Summary - Compact Mobile */}
          <div className="flex justify-around gap-2 bg-purple-50 rounded p-2">
            <div className="text-center flex-1">
              <p className="text-xs text-gray-600">Pending</p>
              <p className="text-xl font-bold text-yellow-600">{pendingOrders.length}</p>
            </div>
            <div className="text-center flex-1">
              <p className="text-xs text-gray-600">Preparing</p>
              <p className="text-xl font-bold text-purple-600">{preparingOrders.length}</p>
            </div>
            <div className="text-center flex-1">
              <p className="text-xs text-gray-600">Cancelled</p>
              <p className="text-xl font-bold text-red-600">{cancelledOrders.length}</p>
            </div>
          </div>
        </div>

        {/* Tablet/Desktop Layout */}
        <div className="hidden md:flex justify-between items-center">
          <div>
            <h1 className="text-xl lg:text-2xl font-bold text-purple-800">Bartender Station</h1>
            <p className="text-xs lg:text-sm text-gray-600">
              {new Date().toLocaleString('en-US', { 
                weekday: 'long', 
                year: 'numeric', 
                month: 'long', 
                day: 'numeric',
                hour: '2-digit',
                minute: '2-digit'
              })}
            </p>
          </div>
          
          {/* Status Summary */}
          <div className="flex gap-3 lg:gap-4">
            <div className="text-center">
              <p className="text-xs lg:text-sm text-gray-600">Pending</p>
              <p className="text-xl lg:text-2xl font-bold text-yellow-600">{pendingOrders.length}</p>
            </div>
            <div className="text-center">
              <p className="text-xs lg:text-sm text-gray-600">Preparing</p>
              <p className="text-xl lg:text-2xl font-bold text-purple-600">{preparingOrders.length}</p>
            </div>
            <div className="text-center">
              <p className="text-xs lg:text-sm text-gray-600">Cancelled</p>
              <p className="text-xl lg:text-2xl font-bold text-red-600">{cancelledOrders.length}</p>
            </div>
          </div>

          {/* Action Buttons */}
          <div className="flex flex-wrap items-center justify-end gap-2">
            <button
              onClick={toggleMute}
              className="bg-gray-200 text-gray-700 px-3 py-2 rounded hover:bg-gray-300 transition flex items-center gap-2"
              title={isMuted ? 'Unmute notifications' : 'Mute notifications'}
            >
              {isMuted ? (
                <VolumeX className="h-4 lg:h-5 w-4 lg:w-5" />
              ) : (
                <Volume2 className="h-4 lg:h-5 w-4 lg:w-5" />
              )}
              <span className="text-sm lg:text-base hidden lg:inline">
                {isMuted ? 'Muted' : 'Sound On'}
              </span>
            </button>
            <button
              onClick={handleClearCancelled}
              disabled={isClearingCancelled || cancelledOrders.length === 0}
              className="bg-red-600 text-white px-3 lg:px-4 py-2 rounded hover:bg-red-700 transition disabled:opacity-50 flex items-center gap-2"
              title="Clear all cancelled orders"
            >
              <Trash2 className={`h-4 lg:h-5 w-4 lg:w-5 ${isClearingCancelled ? 'animate-pulse' : ''}`} />
              <span className="text-sm lg:text-base">Clear Cancelled</span>
            </button>
            <button
              onClick={requestClearAll}
              disabled={clearBoard.isClearing || orders.length === 0}
              className="bg-gray-700 text-white px-3 lg:px-4 py-2 rounded hover:bg-gray-800 transition disabled:opacity-50 flex items-center gap-2"
              title="Clear all items from the board"
            >
              <Eraser className={`h-4 lg:h-5 w-4 lg:w-5 ${clearBoard.isClearing ? 'animate-pulse' : ''}`} />
              <span className="text-sm lg:text-base">Clear All</span>
            </button>
            <button
              onClick={handleRefresh}
              disabled={isRefreshing}
              className="bg-purple-600 text-white px-3 lg:px-4 py-2 rounded hover:bg-purple-700 transition disabled:opacity-50 flex items-center gap-2"
            >
              <RefreshCw className={`h-4 lg:h-5 w-4 lg:w-5 ${isRefreshing ? 'animate-spin' : ''}`} />
              <span className="text-sm lg:text-base">Refresh</span>
            </button>
          </div>
        </div>

        {/* Filter Tabs - Responsive with horizontal scroll */}
        <div className="flex gap-2 mt-3 overflow-x-auto pb-2 snap-x snap-mandatory scrollbar-thin">
          <button
            onClick={() => setFilter('all')}
            className={`flex-shrink-0 px-3 sm:px-4 py-2 rounded text-sm sm:text-base font-medium transition snap-start ${
              filter === 'all' ? 'bg-purple-600 text-white shadow-md' : 'bg-gray-200 text-gray-700 hover:bg-gray-300'
            }`}
          >
            All ({orders.length})
          </button>
          <button
            onClick={() => setFilter(KitchenOrderStatus.PENDING)}
            className={`flex-shrink-0 px-3 sm:px-4 py-2 rounded text-sm sm:text-base font-medium transition snap-start ${
              filter === KitchenOrderStatus.PENDING ? 'bg-yellow-600 text-white shadow-md' : 'bg-gray-200 text-gray-700 hover:bg-gray-300'
            }`}
          >
            Pending ({pendingOrders.length})
          </button>
          <button
            onClick={() => setFilter(KitchenOrderStatus.PREPARING)}
            className={`flex-shrink-0 px-3 sm:px-4 py-2 rounded text-sm sm:text-base font-medium transition snap-start ${
              filter === KitchenOrderStatus.PREPARING ? 'bg-purple-600 text-white shadow-md' : 'bg-gray-200 text-gray-700 hover:bg-gray-300'
            }`}
          >
            Preparing ({preparingOrders.length})
          </button>
          <button
            onClick={() => setFilter(KitchenOrderStatus.CANCELLED)}
            className={`flex-shrink-0 px-3 sm:px-4 py-2 rounded text-sm sm:text-base font-medium transition snap-start ${
              filter === KitchenOrderStatus.CANCELLED ? 'bg-red-600 text-white shadow-md' : 'bg-gray-200 text-gray-700 hover:bg-gray-300'
            }`}
          >
            Cancelled ({cancelledOrders.length})
          </button>
        </div>
      </div>

      {/* Orders by Table - Organized for efficient preparation */}
      <div className="p-2 sm:p-3 md:p-4">
        {filteredOrders.length === 0 ? (
          <div className="text-center py-8 sm:py-12">
            <svg xmlns="http://www.w3.org/2000/svg" className="h-12 w-12 sm:h-16 sm:w-16 mx-auto text-gray-400 mb-3 sm:mb-4" fill="none" viewBox="0 0 24 24" stroke="currentColor">
              <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M9 5H7a2 2 0 00-2 2v12a2 2 0 002 2h10a2 2 0 002-2V7a2 2 0 00-2-2h-2M9 5a2 2 0 002 2h2a2 2 0 002-2M9 5a2 2 0 012-2h2a2 2 0 012 2" />
            </svg>
            <p className="text-lg sm:text-xl text-gray-600">No beverage orders</p>
            <p className="text-xs sm:text-sm text-gray-500 mt-2">Drink orders will appear here</p>
          </div>
        ) : (
          <div className="space-y-3 sm:space-y-4 md:space-y-6">
            {Object.entries(ordersByTable).map(([tableName, tableOrders]) => (
              <div key={tableName} className="bg-white rounded-lg shadow-md p-3 sm:p-4">
                {/* Table Header */}
                <div className="flex flex-col sm:flex-row sm:items-center sm:justify-between mb-3 sm:mb-4 pb-3 border-b gap-2">
                  <div>
                    <h2 className="text-lg sm:text-xl font-bold text-purple-800">
                      {tableName === 'Takeout' ? '📦 Takeout Order' : `🍽️ Table ${tableName}`}
                    </h2>
                    <p className="text-xs sm:text-sm text-gray-600">
                      {tableOrders.length} drink{tableOrders.length > 1 ? 's' : ''} for this table
                    </p>
                  </div>
                  <div className="flex items-center gap-2 text-gray-600">
                    <Clock className="h-4 sm:h-5 w-4 sm:w-5" />
                    <span className="text-xs sm:text-sm">
                      Oldest: {Math.floor(
                        (Date.now() - new Date(tableOrders[0].sent_at).getTime()) / 60000
                      )} min ago
                    </span>
                  </div>
                </div>

                {/* Order Items Grid */}
                <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 xl:grid-cols-4 gap-2 sm:gap-3 md:gap-4">
                  {tableOrders.map((order) => (
                    <OrderCard 
                      key={order.id} 
                      kitchenOrder={order}
                      onStatusChange={handleStatusChange}
                      onRemove={handleRemoveOrder}
                    />
                  ))}
                </div>
              </div>
            ))}
          </div>
        )}
      </div>
    </div>
  );
}
