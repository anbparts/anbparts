// Gerador de QR Code (modo byte, correcao de erro M, versoes 1-15) sem dependencias externas.
// Baseado no algoritmo publico do QR Code (ISO 18004). Uso: qrMatriz('texto') -> boolean[][] (true = modulo escuro).

const ECC_POR_BLOCO_M = [-1, 10, 16, 26, 18, 24, 16, 18, 22, 22, 26, 30, 22, 22, 24, 24];
const NUM_BLOCOS_M = [-1, 1, 1, 1, 2, 2, 4, 4, 4, 5, 5, 5, 8, 9, 9, 10];

function modulosBrutos(ver: number): number {
  let r = (16 * ver + 128) * ver + 64;
  if (ver >= 2) {
    const n = Math.floor(ver / 7) + 2;
    r -= (25 * n - 10) * n - 55;
    if (ver >= 7) r -= 36;
  }
  return r;
}
const codewordsDados = (ver: number) => Math.floor(modulosBrutos(ver) / 8) - ECC_POR_BLOCO_M[ver] * NUM_BLOCOS_M[ver];

function gfMul(x: number, y: number): number {
  let z = 0;
  for (let i = 7; i >= 0; i -= 1) { z = (z << 1) ^ ((z >>> 7) * 0x11d); z ^= ((y >>> i) & 1) * x; }
  return z;
}
function rsDivisor(grau: number): number[] {
  const r: number[] = [];
  for (let i = 0; i < grau - 1; i += 1) r.push(0);
  r.push(1);
  let raiz = 1;
  for (let i = 0; i < grau; i += 1) {
    for (let j = 0; j < r.length; j += 1) { r[j] = gfMul(r[j], raiz); if (j + 1 < r.length) r[j] ^= r[j + 1]; }
    raiz = gfMul(raiz, 2);
  }
  return r;
}
function rsResto(dados: number[], divisor: number[]): number[] {
  const r = divisor.map(() => 0);
  for (const b of dados) {
    const f = b ^ (r.shift() as number);
    r.push(0);
    divisor.forEach((c, i) => { r[i] ^= gfMul(c, f); });
  }
  return r;
}

export function qrMatriz(texto: string): boolean[][] {
  const bytes = Array.from(new TextEncoder().encode(texto));
  let ver = 1;
  for (; ver <= 15; ver += 1) {
    const bitsCount = ver < 10 ? 8 : 16;
    if (4 + bitsCount + bytes.length * 8 <= codewordsDados(ver) * 8) break;
  }
  if (ver > 15) throw new Error('Texto grande demais para o QR');

  // 1) bits de dados
  const bits: number[] = [];
  const add = (val: number, n: number) => { for (let i = n - 1; i >= 0; i -= 1) bits.push((val >>> i) & 1); };
  add(0x4, 4);
  add(bytes.length, ver < 10 ? 8 : 16);
  bytes.forEach((b) => add(b, 8));
  const capBits = codewordsDados(ver) * 8;
  add(0, Math.min(4, capBits - bits.length));
  add(0, (8 - (bits.length % 8)) % 8);
  for (let pad = 0xec; bits.length < capBits; pad ^= 0xec ^ 0x11) add(pad, 8);
  const dados: number[] = [];
  for (let i = 0; i < bits.length; i += 8) { let v = 0; for (let j = 0; j < 8; j += 1) v = (v << 1) | bits[i + j]; dados.push(v); }

  // 2) blocos + Reed-Solomon + intercalacao
  const nBlocos = NUM_BLOCOS_M[ver];
  const eccLen = ECC_POR_BLOCO_M[ver];
  const brutos = Math.floor(modulosBrutos(ver) / 8);
  const nCurtos = nBlocos - (brutos % nBlocos);
  const lenCurto = Math.floor(brutos / nBlocos);
  const divisor = rsDivisor(eccLen);
  const blocos: number[][] = [];
  for (let i = 0, k = 0; i < nBlocos; i += 1) {
    const dat = dados.slice(k, k + lenCurto - eccLen + (i < nCurtos ? 0 : 1));
    k += dat.length;
    const ecc = rsResto(dat, divisor);
    if (i < nCurtos) dat.push(0);
    blocos.push(dat.concat(ecc));
  }
  const tudo: number[] = [];
  for (let i = 0; i < blocos[0].length; i += 1) {
    blocos.forEach((b, j) => { if (i !== lenCurto - eccLen || j >= nCurtos) tudo.push(b[i]); });
  }

  // 3) matriz
  const size = ver * 4 + 17;
  const mod: boolean[][] = Array.from({ length: size }, () => Array(size).fill(false));
  const fn: boolean[][] = Array.from({ length: size }, () => Array(size).fill(false));
  const setFn = (x: number, y: number, v: boolean) => { mod[y][x] = v; fn[y][x] = true; };
  for (let i = 0; i < size; i += 1) { setFn(6, i, i % 2 === 0); setFn(i, 6, i % 2 === 0); }
  const finder = (cx: number, cy: number) => {
    for (let dy = -4; dy <= 4; dy += 1) for (let dx = -4; dx <= 4; dx += 1) {
      const d = Math.max(Math.abs(dx), Math.abs(dy)); const x = cx + dx; const y = cy + dy;
      if (x >= 0 && x < size && y >= 0 && y < size) setFn(x, y, d !== 2 && d !== 4);
    }
  };
  finder(3, 3); finder(size - 4, 3); finder(3, size - 4);
  const pos: number[] = [];
  if (ver > 1) {
    const n = Math.floor(ver / 7) + 2;
    const passo = ver === 32 ? 26 : Math.ceil((ver * 4 + 4) / (n * 2 - 2)) * 2;
    pos.push(6);
    for (let p = size - 7; pos.length < n; p -= passo) pos.splice(1, 0, p);
  }
  pos.forEach((cx, i) => pos.forEach((cy, j) => {
    if ((i === 0 && j === 0) || (i === 0 && j === pos.length - 1) || (i === pos.length - 1 && j === 0)) return;
    for (let dy = -2; dy <= 2; dy += 1) for (let dx = -2; dx <= 2; dx += 1) setFn(cx + dx, cy + dy, Math.max(Math.abs(dx), Math.abs(dy)) !== 1);
  }));
  const formato = (mask: number) => {
    const d = (0 << 3) | mask; // nivel M = 0
    let rem = d;
    for (let i = 0; i < 10; i += 1) rem = (rem << 1) ^ ((rem >>> 9) * 0x537);
    const b = ((d << 10) | rem) ^ 0x5412;
    const bit = (i: number) => ((b >>> i) & 1) !== 0;
    for (let i = 0; i <= 5; i += 1) setFn(8, i, bit(i));
    setFn(8, 7, bit(6)); setFn(8, 8, bit(7)); setFn(7, 8, bit(8));
    for (let i = 9; i < 15; i += 1) setFn(14 - i, 8, bit(i));
    for (let i = 0; i < 8; i += 1) setFn(size - 1 - i, 8, bit(i));
    for (let i = 8; i < 15; i += 1) setFn(8, size - 15 + i, bit(i));
    setFn(8, size - 8, true);
  };
  formato(0); // reserva a area
  if (ver >= 7) {
    let rem = ver;
    for (let i = 0; i < 12; i += 1) rem = (rem << 1) ^ ((rem >>> 11) * 0x1f25);
    const b = (ver << 12) | rem;
    for (let i = 0; i < 18; i += 1) {
      const c = ((b >>> i) & 1) !== 0; const a = size - 11 + (i % 3); const d = Math.floor(i / 3);
      setFn(a, d, c); setFn(d, a, c);
    }
  }
  // dados em zigue-zague
  let idx = 0;
  for (let right = size - 1; right >= 1; right -= 2) {
    if (right === 6) right = 5;
    for (let vert = 0; vert < size; vert += 1) {
      for (let j = 0; j < 2; j += 1) {
        const x = right - j; const up = ((right + 1) & 2) === 0; const y = up ? size - 1 - vert : vert;
        if (!fn[y][x] && idx < tudo.length * 8) { mod[y][x] = ((tudo[idx >>> 3] >>> (7 - (idx & 7))) & 1) !== 0; idx += 1; }
      }
    }
  }
  // 4) mascara: escolhe a de menor penalidade
  const aplica = (mask: number) => {
    for (let y = 0; y < size; y += 1) for (let x = 0; x < size; x += 1) {
      let inv = false;
      switch (mask) {
        case 0: inv = (x + y) % 2 === 0; break;
        case 1: inv = y % 2 === 0; break;
        case 2: inv = x % 3 === 0; break;
        case 3: inv = (x + y) % 3 === 0; break;
        case 4: inv = (Math.floor(x / 3) + Math.floor(y / 2)) % 2 === 0; break;
        case 5: inv = ((x * y) % 2) + ((x * y) % 3) === 0; break;
        case 6: inv = (((x * y) % 2) + ((x * y) % 3)) % 2 === 0; break;
        default: inv = (((x + y) % 2) + ((x * y) % 3)) % 2 === 0; break;
      }
      if (!fn[y][x] && inv) mod[y][x] = !mod[y][x];
    }
  };
  const penalidade = () => {
    let p = 0;
    const linhas: string[] = [];
    for (let y = 0; y < size; y += 1) linhas.push(mod[y].map((v) => (v ? '1' : '0')).join(''));
    for (let x = 0; x < size; x += 1) linhas.push(mod.map((r) => (r[x] ? '1' : '0')).join(''));
    linhas.forEach((s) => {
      let run = 1;
      for (let i = 1; i <= s.length; i += 1) {
        if (i < s.length && s[i] === s[i - 1]) run += 1;
        else { if (run >= 5) p += 3 + (run - 5); run = 1; }
      }
      for (let i = 0; i + 11 <= s.length; i += 1) { const t = s.substr(i, 11); if (t === '00001011101' || t === '10111010000') p += 40; }
    });
    for (let y = 0; y < size - 1; y += 1) for (let x = 0; x < size - 1; x += 1) {
      const c = mod[y][x]; if (c === mod[y][x + 1] && c === mod[y + 1][x] && c === mod[y + 1][x + 1]) p += 3;
    }
    let escuros = 0; mod.forEach((r) => r.forEach((v) => { if (v) escuros += 1; }));
    const total = size * size;
    p += (Math.ceil(Math.abs(escuros * 20 - total * 10) / total) - 1) * 10;
    return p;
  };
  let melhor = 0; let melhorPen = Infinity;
  for (let m = 0; m < 8; m += 1) {
    aplica(m); formato(m);
    const pen = penalidade();
    if (pen < melhorPen) { melhor = m; melhorPen = pen; }
    aplica(m); // desfaz (XOR)
  }
  aplica(melhor); formato(melhor);
  return mod;
}

// ---- Payload PIX estatico (BR Code) ----
const campo = (id: string, v: string) => `${id}${String(v.length).padStart(2, '0')}${v}`;
function crc16(s: string): string {
  let crc = 0xffff;
  for (let i = 0; i < s.length; i += 1) {
    crc ^= s.charCodeAt(i) << 8;
    for (let j = 0; j < 8; j += 1) crc = (crc & 0x8000) !== 0 ? ((crc << 1) ^ 0x1021) & 0xffff : (crc << 1) & 0xffff;
  }
  return crc.toString(16).toUpperCase().padStart(4, '0');
}
const semAcento = (v: string) => v.normalize('NFD').replace(/[̀-ͯ]/g, '').toUpperCase().replace(/[^A-Z0-9 ]/g, '');

export function pixPayload(p: { chave: string; nome: string; cidade: string; valor?: number; txid?: string }): string {
  const nome = semAcento(p.nome).slice(0, 25) || 'RECEBEDOR';
  const cidade = semAcento(p.cidade).slice(0, 15) || 'BRASIL';
  const base = campo('00', '01') + campo('01', '11')
    + campo('26', campo('00', 'br.gov.bcb.pix') + campo('01', p.chave))
    + campo('52', '0000') + campo('53', '986')
    + (p.valor && p.valor > 0 ? campo('54', p.valor.toFixed(2)) : '')
    + campo('58', 'BR') + campo('59', nome) + campo('60', cidade)
    + campo('62', campo('05', (p.txid || '***').slice(0, 25))) + '6304';
  return base + crc16(base);
}
