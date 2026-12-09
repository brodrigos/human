import { ITEMS } from '../shared/data.ts';

const cache = new Map<string, HTMLCanvasElement>();

function shade(hex: string, amount: number): string {
  const n = parseInt(hex.slice(1), 16);
  const r = Math.max(0, Math.min(255, ((n >> 16) & 255) + amount));
  const g = Math.max(0, Math.min(255, ((n >> 8) & 255) + amount));
  const b = Math.max(0, Math.min(255, (n & 255) + amount));
  return `rgb(${r},${g},${b})`;
}

function line(g: CanvasRenderingContext2D, x1: number, y1: number, x2: number, y2: number, w: number, color: string): void {
  g.strokeStyle = color;
  g.lineWidth = w;
  g.lineCap = 'round';
  g.beginPath();
  g.moveTo(x1, y1);
  g.lineTo(x2, y2);
  g.stroke();
}

/** Desenha o ícone de um item em coordenadas 32×32. */
export function paintItem(g: CanvasRenderingContext2D, id: string): void {
  const def = ITEMS[id] ?? { name: id, color: '#999', shape: 'stone' as const };
  const c = def.color;
  const dark = shade(c, -45);
  const light = shade(c, 38);

  switch (def.shape) {
    case 'stick': {
      line(g, 9, 24, 23, 8, 4, dark);
      line(g, 8, 23, 22, 7, 2.4, c);
      line(g, 13, 26, 25, 16, 3.2, dark);
      line(g, 13, 25, 24, 15, 1.8, shade(c, 20));
      break;
    }
    case 'fiber': {
      for (let i = 0; i < 4; i++) {
        const x = 9 + i * 4.5;
        g.strokeStyle = i % 2 ? light : c;
        g.lineWidth = 2;
        g.beginPath();
        g.moveTo(x, 26);
        g.quadraticCurveTo(x + (i - 1.5) * 3, 16, x + (i - 1.5) * 5, 7);
        g.stroke();
      }
      break;
    }
    case 'sapling': {
      line(g, 16, 27, 16, 14, 2.2, dark);
      g.fillStyle = c;
      g.beginPath();
      g.ellipse(11, 12, 5.4, 2.6, -0.5, 0, Math.PI * 2);
      g.fill();
      g.beginPath();
      g.ellipse(21, 11, 5.4, 2.6, 0.5, 0, Math.PI * 2);
      g.fill();
      g.fillStyle = light;
      g.beginPath();
      g.ellipse(10.6, 11.4, 2.2, 1, -0.5, 0, Math.PI * 2);
      g.fill();
      g.beginPath();
      g.ellipse(21.4, 10.4, 2.2, 1, 0.5, 0, Math.PI * 2);
      g.fill();
      break;
    }
    case 'stone': {
      g.fillStyle = c;
      g.beginPath();
      g.moveTo(7, 21);
      g.lineTo(11, 11);
      g.lineTo(20, 8);
      g.lineTo(26, 17);
      g.lineTo(22, 25);
      g.lineTo(11, 25);
      g.closePath();
      g.fill();
      g.fillStyle = light;
      g.beginPath();
      g.moveTo(11, 11);
      g.lineTo(20, 8);
      g.lineTo(22, 14);
      g.lineTo(13, 17);
      g.closePath();
      g.fill();
      g.fillStyle = dark;
      g.beginPath();
      g.moveTo(13, 17);
      g.lineTo(22, 14);
      g.lineTo(22, 25);
      g.lineTo(11, 25);
      g.closePath();
      g.fill();
      break;
    }
    case 'wood': {
      g.fillStyle = c;
      g.beginPath();
      g.roundRect(6, 12, 20, 10, 3);
      g.fill();
      g.fillStyle = dark;
      g.beginPath();
      g.ellipse(25, 17, 3.4, 5, 0, 0, Math.PI * 2);
      g.fill();
      g.strokeStyle = light;
      g.lineWidth = 1.6;
      g.beginPath();
      g.ellipse(25, 17, 1.6, 2.6, 0, 0, Math.PI * 2);
      g.stroke();
      line(g, 9, 15, 20, 15, 1.2, shade(c, 22));
      line(g, 9, 20, 18, 20, 1.2, dark);
      break;
    }
    case 'clay': {
      g.fillStyle = c;
      g.beginPath();
      g.moveTo(6, 24);
      g.quadraticCurveTo(7, 12, 16, 10);
      g.quadraticCurveTo(26, 12, 27, 24);
      g.closePath();
      g.fill();
      g.fillStyle = light;
      g.beginPath();
      g.ellipse(13, 15, 5, 3, -0.4, 0, Math.PI * 2);
      g.fill();
      line(g, 16, 14, 18, 22, 1.2, dark);
      break;
    }
    case 'coal': {
      g.fillStyle = c;
      g.beginPath();
      g.moveTo(8, 20);
      g.lineTo(13, 9);
      g.lineTo(23, 10);
      g.lineTo(26, 20);
      g.lineTo(18, 26);
      g.lineTo(9, 25);
      g.closePath();
      g.fill();
      g.fillStyle = shade(c, 26);
      g.beginPath();
      g.moveTo(13, 9);
      g.lineTo(23, 10);
      g.lineTo(20, 15);
      g.lineTo(12, 15);
      g.closePath();
      g.fill();
      g.fillStyle = 'rgba(255,255,255,0.22)';
      g.fillRect(15, 12, 3, 2);
      break;
    }
    case 'ore': {
      g.fillStyle = '#8a877e';
      g.beginPath();
      g.moveTo(6, 22);
      g.lineTo(10, 10);
      g.lineTo(21, 7);
      g.lineTo(27, 16);
      g.lineTo(23, 25);
      g.lineTo(11, 26);
      g.closePath();
      g.fill();
      g.fillStyle = '#9f9c92';
      g.beginPath();
      g.moveTo(10, 10);
      g.lineTo(21, 7);
      g.lineTo(22, 14);
      g.lineTo(12, 16);
      g.closePath();
      g.fill();
      g.fillStyle = c;
      g.beginPath();
      g.arc(14, 18, 2.6, 0, Math.PI * 2);
      g.arc(20, 20, 2, 0, Math.PI * 2);
      g.arc(22, 12, 1.6, 0, Math.PI * 2);
      g.fill();
      g.fillStyle = shade(c, 55);
      g.beginPath();
      g.arc(13.4, 17.4, 1, 0, Math.PI * 2);
      g.fill();
      break;
    }
    case 'bar': {
      g.fillStyle = dark;
      g.beginPath();
      g.moveTo(7, 21);
      g.lineTo(14, 12);
      g.lineTo(27, 12);
      g.lineTo(20, 21);
      g.closePath();
      g.fill();
      g.fillStyle = c;
      g.beginPath();
      g.moveTo(7, 20);
      g.lineTo(14, 11);
      g.lineTo(27, 11);
      g.lineTo(20, 20);
      g.closePath();
      g.fill();
      g.fillStyle = light;
      g.beginPath();
      g.moveTo(9, 19);
      g.lineTo(15, 12);
      g.lineTo(21, 12);
      g.lineTo(15, 19);
      g.closePath();
      g.fill();
      break;
    }
    case 'plank': {
      g.fillStyle = c;
      g.beginPath();
      g.moveTo(5, 18);
      g.lineTo(16, 10);
      g.lineTo(28, 15);
      g.lineTo(17, 24);
      g.closePath();
      g.fill();
      g.strokeStyle = dark;
      g.lineWidth = 1.1;
      for (let i = 1; i < 3; i++) {
        g.beginPath();
        g.moveTo(6 + i * 5, 20 - i * 2.4);
        g.lineTo(19 + i * 4, 13 + i * 0.6);
        g.stroke();
      }
      break;
    }
    case 'brick': {
      g.fillStyle = c;
      g.beginPath();
      g.roundRect(6, 11, 20, 12, 2);
      g.fill();
      g.strokeStyle = shade(c, -30);
      g.lineWidth = 1.4;
      g.beginPath();
      g.moveTo(16, 11);
      g.lineTo(16, 17);
      g.moveTo(11, 17);
      g.lineTo(11, 23);
      g.moveTo(21, 17);
      g.lineTo(21, 23);
      g.stroke();
      break;
    }
    case 'cord': {
      g.strokeStyle = c;
      g.lineWidth = 3;
      g.beginPath();
      g.arc(16, 16, 7, 0, Math.PI * 2);
      g.stroke();
      g.strokeStyle = dark;
      g.lineWidth = 1;
      g.beginPath();
      g.arc(16, 16, 7, 0.4, 2.2);
      g.stroke();
      g.beginPath();
      g.moveTo(22, 9);
      g.quadraticCurveTo(28, 12, 25, 18);
      g.stroke();
      break;
    }
    case 'axe':
    case 'pick':
    case 'hammer': {
      line(g, 9, 27, 20, 11, 3.4, '#8a6234');
      line(g, 9, 26.6, 19.6, 10.8, 1.6, '#b98f5c');
      if (def.shape === 'axe') {
        g.fillStyle = c;
        g.beginPath();
        g.moveTo(16, 7);
        g.lineTo(27, 10);
        g.lineTo(24, 18);
        g.lineTo(16, 15);
        g.closePath();
        g.fill();
        g.fillStyle = light;
        g.beginPath();
        g.moveTo(16, 7);
        g.lineTo(23, 9);
        g.lineTo(21, 12);
        g.lineTo(16, 11);
        g.closePath();
        g.fill();
      } else if (def.shape === 'pick') {
        g.strokeStyle = c;
        g.lineWidth = 3;
        g.beginPath();
        g.moveTo(11, 13);
        g.quadraticCurveTo(20, 4, 29, 12);
        g.stroke();
        g.strokeStyle = light;
        g.lineWidth = 1.2;
        g.beginPath();
        g.moveTo(12, 12);
        g.quadraticCurveTo(20, 5, 28, 11.4);
        g.stroke();
      } else {
        g.fillStyle = c;
        g.beginPath();
        g.roundRect(17, 6, 11, 8, 2);
        g.fill();
        g.fillStyle = light;
        g.fillRect(19, 8, 5, 2);
      }
      break;
    }
    case 'boat': {
      // Casco visto de cima, com um remo atravessado.
      g.fillStyle = dark;
      g.beginPath();
      g.moveTo(5, 14);
      g.quadraticCurveTo(16, 31, 27, 14);
      g.quadraticCurveTo(16, 20, 5, 14);
      g.closePath();
      g.fill();
      g.fillStyle = c;
      g.beginPath();
      g.moveTo(7, 14.6);
      g.quadraticCurveTo(16, 27, 25, 14.6);
      g.quadraticCurveTo(16, 18.4, 7, 14.6);
      g.closePath();
      g.fill();
      line(g, 8, 21, 27, 10, 2, '#b98f5c');
      g.fillStyle = light;
      g.beginPath();
      g.ellipse(27, 10, 3, 1.6, -0.5, 0, Math.PI * 2);
      g.fill();
      break;
    }
    case 'wire': {
      g.strokeStyle = c;
      g.lineWidth = 3;
      g.beginPath();
      g.moveTo(6, 22);
      g.bezierCurveTo(12, 6, 20, 28, 27, 10);
      g.stroke();
      g.strokeStyle = light;
      g.lineWidth = 1;
      g.beginPath();
      g.moveTo(6, 21);
      g.bezierCurveTo(12, 6.4, 20, 27, 27, 9.6);
      g.stroke();
      break;
    }
  }
}

export function itemIcon(id: string, size = 26): HTMLCanvasElement {
  const key = `${id}:${size}`;
  const hit = cache.get(key);
  if (hit) return hit;
  const c = document.createElement('canvas');
  c.width = 64;
  c.height = 64;
  c.style.width = `${size}px`;
  c.style.height = `${size}px`;
  const g = c.getContext('2d');
  if (g) {
    g.scale(2, 2);
    paintItem(g, id);
  }
  cache.set(key, c);
  return c;
}

/** Ícone de estrutura, reaproveitando formas de item quando existe. */
export function buildIcon(kind: string, size = 26): HTMLCanvasElement {
  const equivalent: Record<string, string> = {
    campfire: 'charcoal',
    workbench: 'plank',
    floor: 'plank',
    wall: 'stone',
    chest: 'plank',
    furnace: 'brick',
  };
  return itemIcon(equivalent[kind] ?? 'stone', size);
}
