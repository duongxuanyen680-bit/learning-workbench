import { useEffect, useRef } from "react";

type Dot = { x: number; y: number; vx: number; vy: number };

export function ParticleField() {
  const canvasRef = useRef<HTMLCanvasElement>(null);

  useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas) {
      return;
    }
    const context = canvas.getContext("2d", { willReadFrequently: true });
    if (!context) {
      return;
    }

    const motion = window.matchMedia("(prefers-reduced-motion: reduce)");
    const scheme = window.matchMedia("(prefers-color-scheme: dark)");
    let frame = 0;
    let lastTime = 0;
    let alive = true;
    let width = 0;
    let height = 0;
    let dpr = 1;
    let dots: Dot[] = [];
    let ink = "#1c1917";
    let speckAlpha = 0.09;

    const moving = () => alive && !motion.matches && !document.hidden;

    const readInk = () => {
      ink = getComputedStyle(document.documentElement).getPropertyValue("--ink").trim() || "#1c1917";
      speckAlpha = scheme.matches ? 0.06 : 0.09;
    };

    const paint = (seconds: number) => {
      context.clearRect(0, 0, width, height);
      if (seconds > 0) {
        for (const dot of dots) {
          dot.x = (dot.x + dot.vx * seconds + width) % width;
          dot.y = (dot.y + dot.vy * seconds + height) % height;
        }
      }
      context.fillStyle = ink;
      context.globalAlpha = speckAlpha;
      const radius = 2.2 * dpr;
      for (const dot of dots) {
        context.beginPath();
        context.arc(dot.x, dot.y, radius, 0, Math.PI * 2);
        context.fill();
      }
      context.globalAlpha = 1;
    };

    const layout = () => {
      dpr = Math.min(2, window.devicePixelRatio || 1);
      width = canvas.width = Math.floor(window.innerWidth * dpr);
      height = canvas.height = Math.floor(window.innerHeight * dpr);
      const count = Math.round(Math.min(18, (window.innerWidth * window.innerHeight) / 64000));
      dots = Array.from({ length: Math.max(count, 8) }, () => ({
        x: Math.random() * width,
        y: Math.random() * height,
        vx: (Math.random() - 0.5) * 15 * dpr,
        vy: (Math.random() - 0.5) * 15 * dpr,
      }));
    };

    const tick = (time: number) => {
      if (!moving()) return;
      // 以秒计速，保持原来 60Hz 的速度，长帧后不追赶积压的位移。
      const elapsed = Math.min(50, time - lastTime);
      lastTime = time;
      paint(elapsed / 1000);
      frame = window.requestAnimationFrame(tick);
    };

    const start = () => {
      readInk();
      window.cancelAnimationFrame(frame);
      paint(0);
      lastTime = performance.now();
      if (moving()) frame = window.requestAnimationFrame(tick);
    };

    const onResize = () => {
      layout();
      start();
    };

    const onVisibility = () => {
      document.documentElement.toggleAttribute("data-paused", document.hidden);
      if (document.hidden) {
        window.cancelAnimationFrame(frame);
        return;
      }
      start();
    };

    // The listener only sees a later change. A tab can already be hidden when this effect runs.
    document.documentElement.toggleAttribute("data-paused", document.hidden);
    layout();
    start();
    window.addEventListener("resize", onResize);
    document.addEventListener("visibilitychange", onVisibility);
    motion.addEventListener("change", start);
    scheme.addEventListener("change", start);

    return () => {
      alive = false;
      window.cancelAnimationFrame(frame);
      window.removeEventListener("resize", onResize);
      document.removeEventListener("visibilitychange", onVisibility);
      motion.removeEventListener("change", start);
      scheme.removeEventListener("change", start);
      document.documentElement.removeAttribute("data-paused");
    };
  }, []);

  return (
    <div className="bg" aria-hidden="true">
      <i />
      <i />
      <i />
      <canvas ref={canvasRef} />
    </div>
  );
}
