import { useState } from 'react';
import './finance.css';

type Point = { day: string; profit: string; sales: string };
// 金额文本来自报表，仅将绘图坐标转换为浮点数。
export function FinanceTrend({
  points,
  title,
  sales,
  profit,
}: {
  points: Point[];
  title: string;
  sales: string;
  profit: string;
}) {
  const [metric, setMetric] = useState<'profit' | 'sales'>('profit');
  const [index, setIndex] = useState<number>();
  if (!points.length) return null;
  const selected = Math.min(index ?? points.length - 1, points.length - 1);
  const focus = points[selected];
  const values = points.map((p) => Number(p[metric]));
  const high = values.reduce((a, b) => Math.max(a, b), 0);
  const low = values.reduce((a, b) => Math.min(a, b), 0);
  const y = (v: number) => (high === low ? 60 : 8 + (104 * (high - v)) / (high - low));
  const step = 800 / points.length;
  const x = (i: number) => step * (i + 0.5);
  const base = y(0);
  const name = metric === 'profit' ? profit : sales;
  return (
    <div className="finance-trend">
      <div className="finance-row">
        <h3>{title}</h3>
        <div className="finance-switch">
          {(['profit', 'sales'] as const).map((k) => (
            <button type="button" key={k} aria-pressed={metric === k} onClick={() => setMetric(k)}>
              {k === 'profit' ? profit : sales}
            </button>
          ))}
        </div>
      </div>
      <div className="finance-reading">
        {focus.day} · {name} <strong>¥{focus[metric]}</strong>
      </div>
      <div className="finance-plot">
        <svg viewBox="0 0 800 120" preserveAspectRatio="none" aria-hidden="true">
          {[8, 60, 112].map((v) => (
            <path key={v} d={`M0 ${v}H800`} stroke="var(--border-color)" strokeDasharray="3 5" />
          ))}
          <path d={`M0 ${base}H800`} stroke="var(--ink-muted)" />
          {values.map((v, i) =>
            v === 0 ? null : (
              <rect
                key={points[i].day}
                x={x(i) - Math.min(14, step * 0.36)}
                y={Math.min(base, y(v))}
                width={Math.min(28, step * 0.72)}
                height={Math.abs(y(v) - base)}
                rx={Math.min(3, step / 5)}
                fill={v < 0 ? 'var(--danger)' : metric === 'profit' ? 'var(--accent)' : 'var(--success)'}
                opacity={selected === i ? 1 : 0.68}
              />
            )
          )}
          <path d={`M${x(selected)} 0v120`} stroke="var(--ink-primary)" strokeDasharray="3 3" />
        </svg>
        {points.length > 1 && (
          <input
            type="range"
            min={0}
            max={points.length - 1}
            value={selected}
            aria-label={`${title} · ${name}`}
            aria-valuetext={`${focus.day} ¥${focus[metric]}`}
            onChange={(e) => setIndex(e.currentTarget.valueAsNumber)}
            onPointerMove={(e) => {
              if (e.pointerType === 'mouse' && !e.buttons) {
                const bounds = e.currentTarget.getBoundingClientRect();
                setIndex(Math.max(0, Math.floor(((e.clientX - bounds.left) * points.length) / bounds.width)));
              }
            }}
          />
        )}
      </div>
      <div className="finance-row finance-axis">
        <span>{points[0].day}</span>
        {points.length > 1 && <span>{points[points.length - 1].day}</span>}
      </div>
    </div>
  );
}
