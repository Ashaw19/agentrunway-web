/**
 * The "+" floats over the right edge of a list, where the amounts are. It
 * goes away while the list scrolls down, as the tab bar does, and comes back
 * on scrolling up, at the top, or at the end (where the list keeps room for
 * it). The rule is pure; useHideOnScroll is the hook a screen uses.
 */
import { useCallback, useEffect, useRef, useState } from "react";

export interface ScrollAt {
  /** How far down the list is. */
  y: number;
  /** The list's height on screen, and the height of everything in it. */
  viewport: number;
  content: number;
}

/** Smaller moves than this change nothing (a finger resting, a bounce). */
const MOVE = 8;

/** Hidden or not after a move, and the spot the next move is measured from. */
export function afterScroll(was: { hidden: boolean; from: number }, at: ScrollAt): { hidden: boolean; from: number } {
  const end = at.content - at.viewport;
  if (at.y <= MOVE || at.y >= end - MOVE) return { hidden: false, from: at.y };
  if (at.y - was.from > MOVE) return { hidden: true, from: at.y };
  if (was.from - at.y > MOVE) return { hidden: false, from: at.y };
  return was;
}

export interface ListScrollEvent {
  nativeEvent: { contentOffset: { y: number }; layoutMeasurement: { height: number }; contentSize: { height: number } };
}

/** What a list just put back on screen reports: it starts at the top. */
export const AT_TOP: ListScrollEvent = {
  nativeEvent: { contentOffset: { y: 0 }, layoutMeasurement: { height: 0 }, contentSize: { height: 0 } },
};

/** `list` says which list is showing (tab, filter, search): a new one starts at the top, with the "+" there. */
export function useHideOnScroll(list: string) {
  const at = useRef({ hidden: false, from: 0 });
  const [hidden, setHidden] = useState(false);
  const onScroll = useCallback((e: ListScrollEvent) => {
    const n = e.nativeEvent;
    at.current = afterScroll(at.current, { y: n.contentOffset.y, viewport: n.layoutMeasurement.height, content: n.contentSize.height });
    setHidden(at.current.hidden);
  }, []);
  useEffect(() => {
    at.current = { hidden: false, from: 0 };
    setHidden(false);
  }, [list]);
  return { hidden, onScroll };
}
