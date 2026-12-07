import * as THREE from "three";

export interface PierTextures {
  asphalt: THREE.CanvasTexture;
  timber: THREE.CanvasTexture;
  concrete: THREE.CanvasTexture;
  zebra: THREE.CanvasTexture;
  redSiding: THREE.CanvasTexture;
  cedar: THREE.CanvasTexture;
  roof: THREE.CanvasTexture;
  eastFacade16m: THREE.CanvasTexture;
  cedarWindows16m: THREE.CanvasTexture;
  cloud: THREE.CanvasTexture;
}

function makeRng(seed: number): () => number {
  let s = seed >>> 0;
  return () => {
    s = (s * 1664525 + 1013904223) >>> 0;
    return s / 0x100000000;
  };
}

export function makeCanvasTex(
  w: number,
  h: number,
  drawFn: (ctx: CanvasRenderingContext2D, w: number, h: number) => void,
  repeatX = 1,
  repeatY = 1
): THREE.CanvasTexture {
  const c = document.createElement("canvas");
  c.width = w;
  c.height = h;
  const ctx = c.getContext("2d");
  if (ctx) drawFn(ctx, w, h);
  const tex = new THREE.CanvasTexture(c);
  tex.wrapS = THREE.RepeatWrapping;
  tex.wrapT = THREE.RepeatWrapping;
  tex.repeat.set(repeatX, repeatY);
  tex.colorSpace = THREE.SRGBColorSpace;
  return tex;
}

export function createPierTextures(): PierTextures {
  const randAsph = makeRng(101);
  const asphalt = makeCanvasTex(
    256,
    256,
    (ctx, w, h) => {
      ctx.fillStyle = "#525860";
      ctx.fillRect(0, 0, w, h);
      for (let i = 0; i < 3200; i++) {
        ctx.fillStyle =
          randAsph() > 0.5 ? "rgba(255,255,255,0.06)" : "rgba(0,0,0,0.08)";
        ctx.fillRect(randAsph() * w, randAsph() * h, 2, 2);
      }
      ctx.fillStyle = "#e2e8f0";
      ctx.fillRect(6, 0, 5, h);
      ctx.fillRect(w - 11, 0, 5, h);
      ctx.fillStyle = "#facc15";
      for (let y = 0; y < h; y += 44) ctx.fillRect(w / 2 - 3, y + 6, 6, 24);
    },
    1,
    14
  );

  const randTimber = makeRng(202);
  const timber = makeCanvasTex(
    256,
    256,
    (ctx, w, h) => {
      ctx.fillStyle = "#9b8770";
      ctx.fillRect(0, 0, w, h);
      for (let y = 0; y < h; y += 16) {
        ctx.fillStyle = `rgba(${130 + randTimber() * 35}, ${112 + randTimber() * 30}, ${90 + randTimber() * 25}, 0.55)`;
        ctx.fillRect(0, y, w, 14);
        ctx.fillStyle = "rgba(35,28,20,0.35)";
        ctx.fillRect(0, y + 14, w, 2);
      }
    },
    3,
    24
  );

  const randConc = makeRng(303);
  const concrete = makeCanvasTex(
    256,
    256,
    (ctx, w, h) => {
      ctx.fillStyle = "#b8b4aa";
      ctx.fillRect(0, 0, w, h);
      for (let i = 0; i < 2400; i++) {
        ctx.fillStyle =
          randConc() > 0.5 ? "rgba(255,255,255,0.07)" : "rgba(40,38,34,0.07)";
        ctx.fillRect(randConc() * w, randConc() * h, 2, 2);
      }
      ctx.strokeStyle = "rgba(60,58,54,0.22)";
      ctx.lineWidth = 2;
      ctx.strokeRect(1, 1, w - 2, h - 2);
    },
    4,
    4
  );

  const zebra = makeCanvasTex(
    128,
    256,
    (ctx, w, h) => {
      ctx.fillStyle = "#7c756d";
      ctx.fillRect(0, 0, w, h);
      ctx.fillStyle = "#f1f5f9";
      for (let y = 8; y < h; y += 28) ctx.fillRect(10, y, w - 20, 14);
    },
    1,
    8
  );

  const redSiding = makeCanvasTex(
    128,
    128,
    (ctx, w, h) => {
      ctx.fillStyle = "#8f2424";
      ctx.fillRect(0, 0, w, h);
      for (let y = 0; y < h; y += 10) {
        ctx.fillStyle = "rgba(0,0,0,0.18)";
        ctx.fillRect(0, y + 8, w, 2);
      }
    },
    3,
    2
  );

  const randCedar = makeRng(404);
  const cedar = makeCanvasTex(
    128,
    128,
    (ctx, w, h) => {
      ctx.fillStyle = "#6c6964";
      ctx.fillRect(0, 0, w, h);
      for (let y = 0; y < h; y += 12) {
        for (let x = 0; x < w; x += 16) {
          ctx.fillStyle = `rgb(${95 + randCedar() * 25}, ${92 + randCedar() * 25}, ${88 + randCedar() * 22})`;
          ctx.fillRect(x, y, 15, 11);
        }
      }
    },
    4,
    3
  );

  const roof = makeCanvasTex(
    128,
    128,
    (ctx, w, h) => {
      ctx.fillStyle = "#2b333d";
      ctx.fillRect(0, 0, w, h);
      for (let y = 0; y < h; y += 10) {
        ctx.fillStyle = "rgba(0,0,0,0.25)";
        ctx.fillRect(0, y + 8, w, 2);
      }
    },
    4,
    4
  );

  const eastFacade16m = makeCanvasTex(
    512,
    256,
    (ctx, w, h) => {
      ctx.fillStyle = "#8c2323";
      ctx.fillRect(0, 0, w, h);
      for (let y = 0; y < h; y += 8) {
        ctx.fillStyle = "rgba(0,0,0,0.16)";
        ctx.fillRect(0, y + 6, w, 2);
      }
      ctx.fillStyle = "#6e1a1a";
      ctx.fillRect(0, 0, w, 10);
      ctx.fillRect(0, h * 0.5 - 5, w, 10);
      const drawWin = (x: number, y: number, ww: number, wh: number) => {
        ctx.fillStyle = "#f8fafc";
        ctx.fillRect(x - 2, y - 2, ww + 4, wh + 4);
        ctx.fillStyle = "#1e293b";
        ctx.fillRect(x, y, ww, wh);
        ctx.fillStyle = "#cbd5e1";
        ctx.fillRect(x + ww * 0.5 - 1, y, 2, wh);
        ctx.fillRect(x, y + wh * 0.5 - 1, ww, 2);
      };
      [42, 102, 250, 310, 415].forEach((wx) => drawWin(wx, 34, 28, 46));
      [34, 88, 142, 310, 364, 418].forEach((wx) => drawWin(wx, 148, 28, 56));
      ctx.fillStyle = "#f8fafc";
      ctx.fillRect(212, 146, 68, 92);
      ctx.fillStyle = "#0f172a";
      ctx.fillRect(216, 150, 28, 86);
      ctx.fillRect(248, 150, 28, 86);
    },
    1,
    1
  );

  const randCedarWin = makeRng(505);
  const cedarWindows16m = makeCanvasTex(
    256,
    256,
    (ctx, w, h) => {
      ctx.fillStyle = "#76736e";
      ctx.fillRect(0, 0, w, h);
      for (let y = 0; y < h; y += 12) {
        for (let x = 0; x < w; x += 16) {
          ctx.fillStyle = `rgb(${102 + randCedarWin() * 24}, ${99 + randCedarWin() * 22}, ${94 + randCedarWin() * 20})`;
          ctx.fillRect(x, y, 15, 11);
        }
      }
      ctx.fillStyle = "#8c2323";
      ctx.fillRect(0, 0, w, 8);
      ctx.fillRect(0, h - 8, w, 8);
      const drawWin = (x: number, y: number, ww: number, wh: number) => {
        ctx.fillStyle = "#8c2323";
        ctx.fillRect(x - 4, y - 4, ww + 8, wh + 8);
        ctx.fillStyle = "#f8fafc";
        ctx.fillRect(x - 2, y - 2, ww + 4, wh + 4);
        ctx.fillStyle = "#1e293b";
        ctx.fillRect(x, y, ww, wh);
        ctx.fillStyle = "#e2e8f0";
        ctx.fillRect(x + ww * 0.5 - 1, y, 2, wh);
      };
      [36, 108, 180].forEach((wx) => {
        drawWin(wx, 34, 34, 42);
        drawWin(wx, 148, 34, 42);
      });
    },
    1,
    1
  );

  const cloud = makeCanvasTex(
    256,
    256,
    (ctx, w, h) => {
      const g = ctx.createRadialGradient(w / 2, h / 2, 10, w / 2, h / 2, w / 2);
      g.addColorStop(0, "rgba(255,255,255,0.85)");
      g.addColorStop(0.55, "rgba(241,245,249,0.45)");
      g.addColorStop(1, "rgba(255,255,255,0)");
      ctx.fillStyle = g;
      ctx.fillRect(0, 0, w, h);
    },
    1,
    1
  );

  return {
    asphalt,
    timber,
    concrete,
    zebra,
    redSiding,
    cedar,
    roof,
    eastFacade16m,
    cedarWindows16m,
    cloud,
  };
}
