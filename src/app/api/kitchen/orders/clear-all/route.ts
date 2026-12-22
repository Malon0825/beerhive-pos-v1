import { NextRequest, NextResponse } from 'next/server';
import { KitchenStatus } from '@/core/services/kitchen/KitchenStatus';
import { AppError } from '@/lib/errors/AppError';

// Force dynamic rendering for this route
export const dynamic = 'force-dynamic';

const MAX_IDS = 500;
const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * POST /api/kitchen/orders/clear-all
 * Clear every ticket shown on a station's board.
 *
 * Body:
 * - destination: 'kitchen' | 'bartender'
 * - ids: IDs of the tickets the station saw when it tapped Clear All. Only
 *   these are cleared, so orders that arrive meanwhile stay on the board.
 *
 * Pending/preparing tickets are marked served (kept for history); cancelled
 * tickets are deleted. Ready/served tickets are not touched.
 */
export async function POST(request: NextRequest) {
  try {
    const body = await request.json().catch(() => null);
    const destination = body?.destination;
    const ids = body?.ids;

    if (destination !== 'kitchen' && destination !== 'bartender') {
      return NextResponse.json(
        { success: false, error: "destination must be 'kitchen' or 'bartender'" },
        { status: 400 }
      );
    }

    if (
      !Array.isArray(ids) ||
      ids.length > MAX_IDS ||
      !ids.every((id: unknown) => typeof id === 'string' && UUID_PATTERN.test(id))
    ) {
      return NextResponse.json(
        { success: false, error: `ids must be a list of up to ${MAX_IDS} order IDs` },
        { status: 400 }
      );
    }

    const { completedIds, removedIds } = await KitchenStatus.clearBoard(destination, ids);
    const count = completedIds.length + removedIds.length;

    return NextResponse.json({
      success: true,
      count,
      completed_ids: completedIds,
      removed_ids: removedIds,
      message: `Cleared ${count} item(s) from the ${destination} board`,
    });
  } catch (error) {
    console.error('POST /api/kitchen/orders/clear-all error:', error);

    if (error instanceof AppError) {
      return NextResponse.json(
        { success: false, error: error.message },
        { status: error.statusCode }
      );
    }

    return NextResponse.json(
      { success: false, error: 'Failed to clear board' },
      { status: 500 }
    );
  }
}
