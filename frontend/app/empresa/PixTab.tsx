'use client';

import { useMemo, useState } from 'react';
import { qrMatriz, pixPayload } from '@/lib/qrcode';

const CHAVE_PIX = '+5511916037454'; // celular (11) 91603-7454 — chave tipo telefone exige o +55
const NOME = 'ANB PARTS';
const CIDADE = 'SAO PAULO';
const TAMANHOS = [256, 384, 512, 768]; // 256 cabe no cartao; os maiores ocupam a linha toda

export default function PixTab({ isPhone }: { isPhone: boolean }) {
  const [tam, setTam] = useState(0); // 0 = popup fechado; senao, lado do QR ampliado
  const [msg, setMsg] = useState('');
  const payload = useMemo(() => pixPayload({ chave: CHAVE_PIX, nome: NOME, cidade: CIDADE }), []);
  const matriz = useMemo(() => qrMatriz(payload), [payload]);
  const borda = 4;
  const n = matriz.length + borda * 2;

  const caminho = useMemo(() => {
    const partes: string[] = [];
    matriz.forEach((linha, y) => linha.forEach((escuro, x) => { if (escuro) partes.push(`M${x + borda} ${y + borda}h1v1h-1z`); }));
    return partes.join('');
  }, [matriz]);

  function baixarPng() {
    const escala = Math.ceil(1200 / n);
    const canvas = document.createElement('canvas');
    canvas.width = n * escala; canvas.height = n * escala;
    const ctx = canvas.getContext('2d');
    if (!ctx) return;
    ctx.fillStyle = '#ffffff'; ctx.fillRect(0, 0, canvas.width, canvas.height);
    ctx.fillStyle = '#000000';
    matriz.forEach((linha, y) => linha.forEach((escuro, x) => { if (escuro) ctx.fillRect((x + borda) * escala, (y + borda) * escala, escala, escala); }));
    canvas.toBlob((blob) => {
      if (!blob) return;
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url; a.download = 'qrcode-pix-anb-parts.png';
      document.body.appendChild(a); a.click(); a.remove();
      setTimeout(() => URL.revokeObjectURL(url), 2000);
    }, 'image/png');
  }

  async function copiar() {
    try { await navigator.clipboard.writeText(payload); setMsg('PIX Copia e Cola copiado'); } catch { setMsg('Não foi possível copiar'); }
    setTimeout(() => setMsg(''), 2500);
  }

  const btn = { border: '1px solid var(--border)', background: 'var(--white)', color: 'var(--ink)', borderRadius: 8, padding: '8px 14px', fontSize: 13, cursor: 'pointer', fontFamily: 'Geist, sans-serif' } as const;

  const qr = (lado: number, fluido: boolean) => (
    <div style={{ background: '#fff', padding: 8, borderRadius: 8, border: '1px solid var(--border)', maxWidth: '100%' }}>
      <svg viewBox={`0 0 ${n} ${n}`} width={lado} height={lado} shapeRendering="crispEdges" style={fluido ? { display: 'block', maxWidth: '100%', height: 'auto' } : { display: 'block' }}>
        <rect width={n} height={n} fill="#ffffff" />
        <path d={caminho} fill="#000000" />
      </svg>
    </div>
  );
  const acoes = (
    <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap', justifyContent: 'center' }}>
      <button type="button" onClick={baixarPng} style={btn}>Salvar imagem (PNG)</button>
      <button type="button" onClick={copiar} style={btn}>Copiar PIX Copia e Cola</button>
    </div>
  );

  return (
    <div style={{ background: 'var(--white)', border: '1px solid var(--border)', borderRadius: 12, padding: isPhone ? 14 : 18, display: 'grid', gap: 12, justifyItems: 'center', alignContent: 'start' }}>
      <div style={{ textAlign: 'center' }}>
        <div style={{ fontSize: 14, fontWeight: 700, color: 'var(--ink)' }}>QR Code PIX</div>
        <div style={{ fontSize: 12, color: 'var(--ink-muted)', marginTop: 2 }}>Chave: (11) 91603-7454 · {NOME}</div>
      </div>
      {qr(256, true)}
      <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap', justifyContent: 'center', alignItems: 'center' }}>
        <span style={{ fontSize: 12.5, color: 'var(--ink-muted)' }}>Ampliar:</span>
        {TAMANHOS.map((t) => (
          <button key={t} type="button" onClick={() => setTam(t)} style={{ ...btn, padding: '6px 10px' }}>{t}px</button>
        ))}
      </div>
      {acoes}
      {msg && !tam ? <div style={{ fontSize: 12.5, color: '#16a34a' }}>{msg}</div> : null}

      {tam ? (
        <div onClick={() => setTam(0)} style={{ position: 'fixed', inset: 0, zIndex: 1000, background: 'rgba(15,23,42,0.6)', display: 'flex', alignItems: 'center', justifyContent: 'center', padding: 12 }}>
          <div onClick={(e) => e.stopPropagation()} style={{ background: 'var(--white)', borderRadius: 14, padding: isPhone ? 14 : 20, display: 'grid', gap: 12, justifyItems: 'center', maxWidth: '100%', maxHeight: '100%', overflow: 'auto', position: 'relative' }}>
            <button type="button" onClick={() => setTam(0)} aria-label="Fechar" style={{ ...btn, position: 'absolute', top: 8, right: 8, padding: '4px 10px' }}>✕</button>
            <div style={{ fontSize: 14, fontWeight: 700, color: 'var(--ink)' }}>QR Code PIX · {NOME}</div>
            {qr(tam, true)}
            <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap', justifyContent: 'center', alignItems: 'center' }}>
              <span style={{ fontSize: 12.5, color: 'var(--ink-muted)' }}>Tamanho:</span>
              {TAMANHOS.map((t) => (
                <button key={t} type="button" onClick={() => setTam(t)} style={{ ...btn, padding: '6px 10px', fontWeight: tam === t ? 700 : 400, borderColor: tam === t ? 'var(--ink)' : 'var(--border)' }}>{t}px</button>
              ))}
            </div>
            {acoes}
            {msg ? <div style={{ fontSize: 12.5, color: '#16a34a' }}>{msg}</div> : null}
          </div>
        </div>
      ) : null}
    </div>
  );
}
