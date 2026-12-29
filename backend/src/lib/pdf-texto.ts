// Leitura simples do texto de um PDF (sem dependencia externa) e busca de linha digitavel / Pix copia e cola.
// Cobre o que os PDFs dos Correios usam: streams Flate, fontes padrao (WinAnsi) e fontes embutidas com ToUnicode.
import zlib from 'zlib';

type Objeto = { dict: string; stream: Buffer | null };
type Cmap = { largura: number; mapa: Map<number, string> };

function lerObjetos(pdf: Buffer) {
  const objs = new Map<number, Objeto>();
  const txt = pdf.toString('latin1');
  const re = /(\d+)\s+\d+\s+obj\b/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(txt))) {
    const inicio = re.lastIndex;
    const fim = txt.indexOf('endobj', inicio);
    if (fim < 0) break;
    let corpo = txt.slice(inicio, fim);
    let stream: Buffer | null = null;
    const s = /stream\r?\n/.exec(corpo);
    if (s) {
      const ini = inicio + s.index + s[0].length;
      const fimStream = txt.indexOf('endstream', ini);
      if (fimStream < 0) break;
      stream = pdf.subarray(ini, fimStream);
      const dict = corpo.slice(0, s.index);
      if (/\/FlateDecode/.test(dict)) {
        try { stream = zlib.inflateSync(stream, { finishFlush: zlib.constants.Z_SYNC_FLUSH }); } catch { stream = null; }
      }
      corpo = dict;
      re.lastIndex = txt.indexOf('endobj', fimStream);
    }
    objs.set(Number(m[1]), { dict: corpo, stream });
  }

  // objetos guardados dentro de object streams (PDF 1.5+)
  for (const o of Array.from(objs.values())) {
    if (!o.stream || !/\/Type\s*\/ObjStm/.test(o.dict)) continue;
    const n = Number(/\/N\s+(\d+)/.exec(o.dict)?.[1] || 0);
    const primeiro = Number(/\/First\s+(\d+)/.exec(o.dict)?.[1] || 0);
    const conteudo = o.stream.toString('latin1');
    const cabecalho = conteudo.slice(0, primeiro).trim().split(/\s+/).map(Number);
    for (let i = 0; i < n; i++) {
      const fim = i + 1 < n ? primeiro + cabecalho[i * 2 + 3] : conteudo.length;
      objs.set(cabecalho[i * 2], { dict: conteudo.slice(primeiro + cabecalho[i * 2 + 1], fim), stream: null });
    }
  }
  return objs;
}

const hexParaTexto = (hex: string) => {
  let out = '';
  for (let i = 0; i + 4 <= hex.length; i += 4) out += String.fromCharCode(parseInt(hex.slice(i, i + 4), 16));
  return out;
};

function lerCmap(conteudo: string): Cmap {
  const mapa = new Map<number, string>();
  let largura = 2;
  for (const bloco of conteudo.match(/beginbfchar[\s\S]*?endbfchar/g) || []) {
    const re = /<([0-9A-Fa-f]+)>\s*<([0-9A-Fa-f]+)>/g;
    let m: RegExpExecArray | null;
    while ((m = re.exec(bloco))) { largura = m[1].length / 2; mapa.set(parseInt(m[1], 16), hexParaTexto(m[2])); }
  }
  for (const bloco of conteudo.match(/beginbfrange[\s\S]*?endbfrange/g) || []) {
    const re = /<([0-9A-Fa-f]+)>\s*<([0-9A-Fa-f]+)>\s*(<[0-9A-Fa-f]+>|\[[^\]]*\])/g;
    let m: RegExpExecArray | null;
    while ((m = re.exec(bloco))) {
      largura = m[1].length / 2;
      const de = parseInt(m[1], 16);
      const ate = parseInt(m[2], 16);
      if (m[3].startsWith('[')) {
        const itens = m[3].match(/<[0-9A-Fa-f]+>/g) || [];
        itens.forEach((item, i) => mapa.set(de + i, hexParaTexto(item.slice(1, -1))));
      } else {
        const base = parseInt(m[3].slice(1, -1), 16);
        for (let c = de; c <= ate && c - de < 512; c++) mapa.set(c, String.fromCharCode(base + c - de));
      }
    }
  }
  return { largura, mapa };
}

// nome da fonte (F1, F2...) -> ToUnicode, quando a fonte tem um
function lerFontes(objs: Map<number, Objeto>) {
  const fontes = new Map<string, Cmap>();
  for (const o of Array.from(objs.values())) {
    const re = /\/Font\s*(<<([\s\S]*?)>>|(\d+)\s+\d+\s+R)/g;
    let m: RegExpExecArray | null;
    while ((m = re.exec(o.dict))) {
      const dict = m[2] !== undefined ? m[2] : objs.get(Number(m[3]))?.dict || '';
      const par = /\/([^\s\/<>\[\]()]+)\s+(\d+)\s+\d+\s+R/g;
      let p: RegExpExecArray | null;
      while ((p = par.exec(dict))) {
        const ref = /\/ToUnicode\s+(\d+)\s+\d+\s+R/.exec(objs.get(Number(p[2]))?.dict || '');
        const stream = ref ? objs.get(Number(ref[1]))?.stream : null;
        if (stream) fontes.set(p[1], lerCmap(stream.toString('latin1')));
      }
    }
  }
  return fontes;
}

const ESCAPES: Record<string, string> = { n: '\n', r: '\r', t: '\t', b: '\b', f: '\f', '(': '(', ')': ')', '\\': '\\' };

function textoDoStream(c: string, fontes: Map<string, Cmap>) {
  let saida = '';
  let fonte: Cmap | undefined;
  let linha = 0;
  let linhaAnterior: number | null = null;
  let operandos: any[] = [];

  const decodificar = (bytes: string) => {
    if (!fonte) return bytes;
    let out = '';
    for (let i = 0; i < bytes.length; i += fonte.largura) {
      let codigo = 0;
      for (let j = 0; j < fonte.largura; j++) codigo = codigo * 256 + (bytes.charCodeAt(i + j) || 0);
      out += fonte.mapa.get(codigo) ?? '';
    }
    return out;
  };
  const escrever = (t: string) => {
    if (!t) return;
    if (linhaAnterior !== null) saida += Math.abs(linha - linhaAnterior) > 1 ? '\n' : ' ';
    linhaAnterior = linha;
    saida += t;
  };

  let i = 0;
  while (i < c.length) {
    const ch = c[i];
    if (ch === '(') {
      let nivel = 1;
      let s = '';
      i++;
      while (i < c.length && nivel > 0) {
        const x = c[i];
        if (x === '\\') {
          const prox = c[i + 1];
          const octal = /^[0-7]{1,3}/.exec(c.slice(i + 1, i + 4));
          if (octal) { s += String.fromCharCode(parseInt(octal[0], 8)); i += 1 + octal[0].length; continue; }
          if (prox !== '\n' && prox !== '\r') s += ESCAPES[prox] ?? prox;
          i += 2;
          continue;
        }
        if (x === '(') nivel++;
        if (x === ')') { nivel--; if (!nivel) { i++; break; } }
        s += x;
        i++;
      }
      operandos.push({ s });
    } else if (ch === '<' && c[i + 1] !== '<') {
      const fim = c.indexOf('>', i);
      if (fim < 0) break;
      let hex = c.slice(i + 1, fim).replace(/\s/g, '');
      if (hex.length % 2) hex += '0';
      operandos.push({ s: Buffer.from(hex, 'hex').toString('latin1') });
      i = fim + 1;
    } else if (/[\s\[\]<>]/.test(ch)) {
      i++;
    } else {
      const m = /^\/?[^\s\[\]<>()\/]*/.exec(c.slice(i, i + 80));
      const tok = m && m[0] ? m[0] : ch;
      i += tok.length;
      if (tok[0] === '/' || /^[+-]?(\d+\.?\d*|\.\d+)$/.test(tok)) { operandos.push(tok); continue; }
      const nums = operandos.filter((o) => typeof o === 'string' && o[0] !== '/').map(Number);
      const strings = operandos.filter((o) => typeof o === 'object').map((o) => o.s as string);
      if (tok === 'Tf') fonte = fontes.get(String(operandos.find((o) => typeof o === 'string' && o[0] === '/') || '').slice(1));
      else if (tok === 'Tm') linha = nums[5] || 0;
      else if (tok === 'Td' || tok === 'TD') linha += nums[1] || 0;
      else if (tok === 'T*') linha -= 12;
      else if (tok === 'BT') linha = 0;
      else if (tok === 'Tj' || tok === 'TJ' || tok === "'" || tok === '"') escrever(strings.map(decodificar).join(''));
      operandos = [];
    }
  }
  return saida;
}

export function extrairTextoPdf(pdf: Buffer): string {
  const objs = lerObjetos(pdf);
  const fontes = lerFontes(objs);
  const partes: string[] = [];
  for (const o of Array.from(objs.values())) {
    if (!o.stream) continue;
    const conteudo = o.stream.toString('latin1');
    if (!/\bBT\b/.test(conteudo) || /beginbf(char|range)/.test(conteudo)) continue;
    partes.push(textoDoStream(conteudo, fontes));
  }
  return partes.join('\n');
}

function mod10(campo: string) {
  let soma = 0;
  let peso = 2;
  for (let i = campo.length - 1; i >= 0; i--) {
    const v = Number(campo[i]) * peso;
    soma += v > 9 ? v - 9 : v;
    peso = peso === 2 ? 1 : 2;
  }
  return (10 - (soma % 10)) % 10;
}

function restoMod11(campo: string) {
  let soma = 0;
  let peso = 2;
  for (let i = campo.length - 1; i >= 0; i--) {
    soma += Number(campo[i]) * peso;
    peso = peso === 9 ? 2 : peso + 1;
  }
  return soma % 11;
}

// so aceita se todos os digitos verificadores baterem
export function linhaDigitavelValida(d: string) {
  if (d.length === 47) {
    if (mod10(d.slice(0, 9)) !== Number(d[9]) || mod10(d.slice(10, 20)) !== Number(d[20]) || mod10(d.slice(21, 31)) !== Number(d[31])) return false;
    const barras = d.slice(0, 4) + d.slice(33, 47) + d.slice(4, 9) + d.slice(10, 20) + d.slice(21, 31);
    const r = 11 - restoMod11(barras);
    return (r === 0 || r >= 10 ? 1 : r) === Number(d[32]);
  }
  if (d.length === 48 && d[0] === '8') {
    const usaMod10 = d[2] === '6' || d[2] === '7';
    for (let i = 0; i < 48; i += 12) {
      const bloco = d.slice(i, i + 11);
      const r = restoMod11(bloco);
      const dv = usaMod10 ? mod10(bloco) : r < 2 ? 0 : r === 10 ? 1 : 11 - r;
      if (dv !== Number(d[i + 11])) return false;
    }
    return true;
  }
  return false;
}

export function acharLinhaDigitavel(texto: string): string | null {
  const trechos = texto.match(/\d[\d.\- \t]{45,110}\d/g) || [];
  for (const trecho of trechos) {
    const digitos = trecho.replace(/\D/g, '');
    for (const tamanho of [47, 48]) {
      for (let i = 0; i + tamanho <= digitos.length; i++) {
        const candidato = digitos.slice(i, i + tamanho);
        if (linhaDigitavelValida(candidato)) return candidato;
      }
    }
  }
  return null;
}

function crc16(s: string) {
  let crc = 0xffff;
  for (let i = 0; i < s.length; i++) {
    crc ^= s.charCodeAt(i) << 8;
    for (let b = 0; b < 8; b++) crc = (crc & 0x8000 ? (crc << 1) ^ 0x1021 : crc << 1) & 0xffff;
  }
  return crc.toString(16).toUpperCase().padStart(4, '0');
}

// Pix "copia e cola", so quando vem escrito no PDF e o CRC confere (QR desenhado nao e lido).
export function acharPixCopiaECola(texto: string): string | null {
  for (const base of [texto.replace(/\n/g, ''), texto.replace(/\n/g, ' ')]) {
    const candidatos = base.match(/000201[\s\S]{20,500}?6304[0-9A-Fa-f]{4}/g) || [];
    for (const c of candidatos) {
      if (crc16(c.slice(0, -4)) === c.slice(-4).toUpperCase()) return c;
    }
  }
  return null;
}
