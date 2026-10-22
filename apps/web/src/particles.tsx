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
    let alive = true;
    let width = 0;
    let height = 0;
    let dpr = 1;
    let dots: Dot[] = [];

    const moving = () => alive && !motion.matches && !document.hidden;

    const paint = (move: boolean) => {
      const accent =
        getComputedStyle(document.documentElement).getPropertyValue("--accent").trim() || "#3b6fe0";
      context.clearRect(0, 0, width, height);
      const reach = 130 * dpr;
      if (move) {
        for (const dot of dots) {
          dot.x = (dot.x + dot.vx + width) % width;
          dot.y = (dot.y + dot.vy + height) % height;
        }
      }
      context.strokeStyle = accent;
      context.fillStyle = accent;
      for (let i = 0; i < dots.length; i += 1) {
        const a = dots[i];
        if (!a) {
          continue;
        }
        for (let j = i + 1; j < dots.length; j += 1) {
          const b = dots[j];
          if (!b) {
            continue;
          }
          const distance = Math.hypot(a.x - b.x, a.y - b.y);
          if (distance < reach) {
            context.globalAlpha = (1 - distance / reach) * 0.22;
            context.lineWidth = dpr * 0.8;
            context.beginPath();
            context.moveTo(a.x, a.y);
            context.lineTo(b.x, b.y);
            context.stroke();
          }
        }
        context.globalAlpha = 0.45;
        context.beginPath();
        context.arc(a.x, a.y, 1.6 * dpr, 0, Math.PI * 2);
        context.fill();
      }
      context.globalAlpha = 1;
    };

    const layout = () => {
      dpr = Math.min(2, window.devicePixelRatio || 1);
      width = canvas.width = Math.floor(window.innerWidth * dpr);
      height = canvas.height = Math.floor(window.innerHeight * dpr);
      const count = Math.round(Math.min(70, (window.innerWidth * window.innerHeight) / 18000));
      dots = Array.from({ length: Math.max(count, 1) }, () => ({
        x: Math.random() * width,
        y: Math.random() * height,
        vx: (Math.random() - 0.5) * 0.25 * dpr,
        vy: (Math.random() - 0.5) * 0.25 * dpr,
      }));
    };

    const tick = () => {
      if (!alive) {
        return;
      }
      paint(moving());
      if (moving()) {
        frame = window.requestAnimationFrame(tick);
      }
    };

    const start = () => {
      window.cancelAnimationFrame(frame);
      tick();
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
