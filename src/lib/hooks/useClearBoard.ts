'use client';

import { useCallback, useState } from 'react';
import { useToast } from '@/lib/hooks/useToast';

interface UseClearBoardOptions {
  /** Station whose board is cleared */
  destination: 'kitchen' | 'bartender';
  /** Called with the IDs of the tickets that were cleared */
  onCleared: (clearedIds: string[]) => void | Promise<void>;
}

/**
 * Clear All for a kitchen/bartender board.
 *
 * requestClearAll(ids) opens the confirmation with the tickets visible at that
 * moment; confirmClearAll() clears exactly those tickets. Orders that arrive
 * while the confirmation is open are not included, so they stay on the board.
 */
export function useClearBoard({ destination, onCleared }: UseClearBoardOptions) {
  const [pendingIds, setPendingIds] = useState<string[] | null>(null);
  const [isClearing, setIsClearing] = useState(false);
  // Kept after the dialog closes so its text does not change while it fades out
  const [confirmCount, setConfirmCount] = useState(0);
  const { toast } = useToast();

  const requestClearAll = useCallback((ids: string[]) => {
    if (ids.length === 0) return;
    setPendingIds(ids);
    setConfirmCount(ids.length);
  }, []);

  const setConfirmOpen = useCallback((open: boolean) => {
    if (!open && !isClearing) setPendingIds(null);
  }, [isClearing]);

  const confirmClearAll = useCallback(async () => {
    if (!pendingIds || isClearing) return;

    try {
      setIsClearing(true);

      const response = await fetch('/api/kitchen/orders/clear-all', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ destination, ids: pendingIds }),
      });
      const data = await response.json();

      if (data.success) {
        setPendingIds(null);
        toast({ title: 'Board cleared', description: `Cleared ${data.count} item(s)` });
        await onCleared([...(data.completed_ids || []), ...(data.removed_ids || [])]);
      } else {
        toast({
          title: 'Error',
          description: `Failed to clear board: ${data.error}`,
          variant: 'destructive',
        });
      }
    } catch (err) {
      console.error('Error clearing board:', err);
      toast({ title: 'Error', description: 'Failed to clear board', variant: 'destructive' });
    } finally {
      setIsClearing(false);
    }
  }, [destination, isClearing, onCleared, pendingIds, toast]);

  return {
    isConfirmOpen: pendingIds !== null,
    confirmCount,
    isClearing,
    requestClearAll,
    confirmClearAll,
    setConfirmOpen,
  };
}
