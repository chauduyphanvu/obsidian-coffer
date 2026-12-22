/** Longer than this without a break and a frame is late: at 60 frames a second each has 16 ms, and drawing takes its part. */
const HOLD_MS = 8;
/** A frame asked for this long ago is overdue: the work then waits for it, as short breaks alone can go on for seconds without one. */
const OVERDUE_MS = 25;
/** No frame after this long means that none is drawn, as in a window that is hidden: the work goes on without them. */
const DARK_MS = 100;

/** One turn of the event loop. A message and not a timer, which waits 4 ms or more, and in a window behind others up to a second. */
function turn(): Promise<void> {
  return new Promise((resolve) => {
    const { port1, port2 } = new MessageChannel();
    port1.onmessage = () => {
      port1.close();
      resolve();
    };
    port2.postMessage(0);
  });
}

/**
 * For long work on the main thread: awaited between its steps, the returned function lets the app draw and take input
 * whenever the work has held the thread for a while, and otherwise costs next to nothing. Steps running side by side
 * share one, so that they all stop for the same break.
 */
export function breather(): () => Promise<void> | undefined {
  let since = performance.now();
  let pause: Promise<void> | undefined;
  /** The frame asked for and not drawn yet, and when that was. */
  let frame: Promise<void> | undefined;
  let asked = 0;
  let dark = false;

  const rest = async (): Promise<void> => {
    // The command line has no frames.
    if (!frame && typeof requestAnimationFrame === 'function') {
      asked = performance.now();
      frame = new Promise<void>((resolve) => requestAnimationFrame(() => resolve())).then(() => {
        frame = undefined;
        dark = false;
      });
    }
    if (frame && !dark && performance.now() - asked >= OVERDUE_MS) {
      let timer: ReturnType<typeof setTimeout> | undefined;
      await Promise.race([frame, new Promise<void>((resolve) => (timer = setTimeout(() => resolve(void (dark = true)), DARK_MS)))]);
      clearTimeout(timer);
    }
    // After a frame's callbacks comes its drawing, which this lets through too.
    await turn();
    since = performance.now();
    pause = undefined;
  };

  return () => {
    if (!pause && performance.now() - since >= HOLD_MS) pause = rest();
    return pause;
  };
}
