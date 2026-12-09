import { useCallback, useEffect, useRef, useState } from 'react';
import { Keyboard, Platform, TextInput } from 'react-native';

const SHOW_EVENT = Platform.OS === 'ios' ? 'keyboardWillShow' : 'keyboardDidShow';
const HIDE_EVENT = Platform.OS === 'ios' ? 'keyboardWillHide' : 'keyboardDidHide';

/** Height of the on-screen keyboard (0 when hidden). */
export function useKeyboardHeight() {
  const [height, setHeight] = useState(0);
  useEffect(() => {
    const showSub = Keyboard.addListener(SHOW_EVENT, (e) => setHeight(e?.endCoordinates?.height || 0));
    const hideSub = Keyboard.addListener(HIDE_EVENT, () => setHeight(0));
    return () => {
      showSub.remove();
      hideSub.remove();
    };
  }, []);
  return height;
}

/**
 * Scrolls the currently focused TextInput inside `scrollRef` so it sits near the top of
 * the visible area (with `offset` px of breathing room above it).
 */
export function scrollFocusedInputIntoView(scrollRef, offset = 90) {
  const input = TextInput.State?.currentlyFocusedInput?.();
  const scroll = scrollRef?.current;
  const inner = scroll?.getInnerViewRef?.() || scroll?.getInnerViewNode?.();
  if (!input || !scroll || !inner || typeof input.measureLayout !== 'function') return;
  try {
    input.measureLayout(
      inner,
      (_x, y) => scroll.scrollTo({ y: Math.max(0, y - offset), animated: true }),
      () => {}
    );
  } catch {
    // input is not inside this scroll view
  }
}

/**
 * Keeps a full-screen container (a screen or a bottom-sheet overlay) clear of the keyboard,
 * on every Android version.
 *
 * Some windows shrink by themselves when the keyboard opens (adjustResize, most Modals);
 * Android 15 edge-to-edge screens do not. Instead of guessing, this measures how much the
 * container actually shrank and returns only the missing space as `bottomInset`, so the
 * content is never lifted twice or left under the keyboard.
 *
 * Usage:
 *   const kb = useKeyboardAvoidance({ scrollRef });
 *   <View style={[{ flex: 1 }, { paddingBottom: kb.bottomInset }]} onLayout={kb.onLayout}>
 *     <ScrollView ref={scrollRef} keyboardShouldPersistTaps="handled">...</ScrollView>
 *   </View>
 *
 * `availableHeight` is the height left above the keyboard (use it to cap a sheet's height).
 */
export function useKeyboardAvoidance({ scrollRef, focusOffset = 90 } = {}) {
  const [state, setState] = useState({ bottomInset: 0, availableHeight: 0, keyboardVisible: false });
  const baseHeight = useRef(0); // container height with keyboard hidden
  const currentHeight = useRef(0); // latest measured container height
  const keyboardHeight = useRef(0);

  const recompute = useCallback(() => {
    const kb = keyboardHeight.current;
    if (!kb) {
      setState({ bottomInset: 0, availableHeight: currentHeight.current, keyboardVisible: false });
      return;
    }
    const shrunkBy = Math.max(0, baseHeight.current - currentHeight.current);
    // iOS screens use KeyboardAvoidingView for this; only Android needs the measured inset.
    const bottomInset = Platform.OS === 'android' ? Math.max(0, Math.round(kb - shrunkBy)) : 0;
    setState({
      bottomInset,
      availableHeight: Math.max(0, currentHeight.current - bottomInset),
      keyboardVisible: true,
    });
  }, []);

  const baseWidth = useRef(0);
  const onLayout = useCallback(
    (e) => {
      const { width = 0, height = 0 } = e?.nativeEvent?.layout || {};
      currentHeight.current = height;
      // The full (keyboard-free) height is the tallest seen at this width. Android may shrink
      // the window just before it reports the keyboard, so "height when hidden" is unreliable.
      if (width !== baseWidth.current) {
        baseWidth.current = width;
        baseHeight.current = height;
      } else {
        baseHeight.current = Math.max(baseHeight.current, height);
      }
      recompute();
    },
    [recompute]
  );

  useEffect(() => {
    let timer = null;
    const showSub = Keyboard.addListener(SHOW_EVENT, (e) => {
      keyboardHeight.current = e?.endCoordinates?.height || 0;
      recompute();
      // Let a system resize (if any) arrive through onLayout, then bring the input into view.
      clearTimeout(timer);
      timer = setTimeout(() => {
        recompute();
        if (scrollRef) setTimeout(() => scrollFocusedInputIntoView(scrollRef, focusOffset), 60);
      }, 120);
    });
    const hideSub = Keyboard.addListener(HIDE_EVENT, () => {
      keyboardHeight.current = 0;
      clearTimeout(timer);
      recompute();
    });
    return () => {
      clearTimeout(timer);
      showSub.remove();
      hideSub.remove();
    };
  }, [recompute, scrollRef, focusOffset]);

  /** Call from a TextInput's onFocus when the keyboard is already open (switching fields). */
  const onInputFocus = useCallback(() => {
    if (keyboardHeight.current && scrollRef) {
      setTimeout(() => scrollFocusedInputIntoView(scrollRef, focusOffset), 80);
    }
  }, [scrollRef, focusOffset]);

  return { ...state, onLayout, onInputFocus };
}
