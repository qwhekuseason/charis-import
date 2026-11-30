import React, { useMemo, useState } from 'react';
import { Area, AreaChart, CartesianGrid, ResponsiveContainer, Tooltip, XAxis, YAxis } from 'recharts';
import { TrendingUp, TrendingDown, Wallet, ShoppingBag, Receipt, Hourglass } from 'lucide-react';
import './SalesOverview.css';

// Admin "Overview": how sales are going, at a glance. Built only from the orders already loaded.
// Paid = payment marked PAID and the order not cancelled. Days are by order date (Ghana time = UTC).
const DAY = 24 * 60 * 60 * 1000;
const RANGES = [[7, '7 days'], [30, '30 days'], [90, '90 days']];
const cedis = (n) => `GH₵${Math.round(n || 0).toLocaleString('en-GB')}`;
const cedis2 = (n) => `GH₵${Number(n || 0).toLocaleString('en-GB', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
const dayKey = (d) => new Date(d).toISOString().slice(0, 10);
const shortDay = (key) => new Date(`${key}T00:00:00Z`).toLocaleDateString('en-GB', { day: 'numeric', month: 'short', timeZone: 'UTC' });
const isPaid = (o) => o.paymentStatus === 'PAID' && o.orderStatus !== 'CANCELLED';
const awaitingPayment = (o) => ['PENDING', 'VERIFYING'].includes(o.paymentStatus) && o.orderStatus !== 'CANCELLED';

const ChartTip = ({ active, payload, label }) => {
  if (!active || !payload?.length) return null;
  const { sales, orders } = payload[0].payload;
  return (
    <div className="so-tip">
      <strong>{shortDay(label)}</strong>
      <span>{cedis2(sales)}</span>
      <small>{orders} paid order{orders === 1 ? '' : 's'}</small>
    </div>
  );
};

export const SalesOverview = ({ orders, onOpenOrders }) => {
  const [days, setDays] = useState(30);

  const data = useMemo(() => {
    const today = new Date(new Date().toISOString().slice(0, 10)).getTime();
    const start = today - (days - 1) * DAY;
    const prevStart = start - days * DAY;
    const inRange = (o, from, to) => { const t = new Date(o.createdAt).getTime(); return t >= from && t < to; };

    const paid = orders.filter(isPaid);
    const now = paid.filter((o) => inRange(o, start, today + DAY));
    const before = paid.filter((o) => inRange(o, prevStart, start));
    const sum = (list) => list.reduce((s, o) => s + (o.total || 0), 0);

    // One point per day, including days with no sales, so the chart doesn't skip gaps.
    const byDay = new Map();
    for (let t = start; t <= today; t += DAY) byDay.set(dayKey(t), { day: dayKey(t), sales: 0, orders: 0 });
    now.forEach((o) => { const p = byDay.get(dayKey(o.createdAt)); if (p) { p.sales += o.total || 0; p.orders += 1; } });

    // Best sellers by money taken (price × quantity on paid orders in the range).
    const products = new Map();
    now.forEach((o) => (Array.isArray(o.items) ? o.items : []).forEach((i) => {
      const key = i.id || i.name;
      const row = products.get(key) || { name: i.name || 'Item', revenue: 0, qty: 0 };
      row.revenue += (Number(i.price) || 0) * (Number(i.qty ?? i.quantity) || 0);
      row.qty += Number(i.qty ?? i.quantity) || 0;
      products.set(key, row);
    }));
    const top = [...products.values()].sort((a, b) => b.revenue - a.revenue).slice(0, 5);

    const sales = sum(now);
    const prevSales = sum(before);
    const waiting = orders.filter(awaitingPayment);
    return {
      series: [...byDay.values()],
      sales,
      change: prevSales > 0 ? Math.round(((sales - prevSales) / prevSales) * 100) : null,
      count: now.length,
      average: now.length ? sales / now.length : 0,
      items: now.reduce((s, o) => s + (Array.isArray(o.items) ? o.items.reduce((n, i) => n + (Number(i.qty ?? i.quantity) || 0), 0) : 0), 0),
      waitingCount: waiting.length,
      waitingTotal: sum(waiting),
      top,
    };
  }, [orders, days]);

  const best = data.top[0]?.revenue || 1;

  return (
    <section className="so" aria-labelledby="so-title">
      <header className="so-head">
        <div>
          <h2 id="so-title">Sales <em>overview</em></h2>
          <p>Paid orders in the last {days} days, by order date.</p>
        </div>
        <div className="so-range" role="tablist" aria-label="Period">
          {RANGES.map(([value, label]) => (
            <button key={value} type="button" role="tab" aria-selected={days === value} className={days === value ? 'is-on' : ''} onClick={() => setDays(value)}>{label}</button>
          ))}
        </div>
      </header>

      <div className="so-kpis">
        <div className="so-kpi is-lead">
          <span className="so-kpi-label"><Wallet size={15} aria-hidden="true" /> Paid sales</span>
          <strong>{cedis(data.sales)}</strong>
          {data.change === null
            ? <small>Nothing to compare with yet</small>
            : <small className={data.change >= 0 ? 'is-up' : 'is-down'}>
                {data.change >= 0 ? <TrendingUp size={14} aria-hidden="true" /> : <TrendingDown size={14} aria-hidden="true" />}
                {data.change >= 0 ? '+' : ''}{data.change}% on the {days} days before
              </small>}
        </div>
        <div className="so-kpi">
          <span className="so-kpi-label"><Receipt size={15} aria-hidden="true" /> Paid orders</span>
          <strong>{data.count}</strong>
          <small>{data.items} item{data.items === 1 ? '' : 's'} sold</small>
        </div>
        <div className="so-kpi">
          <span className="so-kpi-label"><ShoppingBag size={15} aria-hidden="true" /> Average order</span>
          <strong>{cedis(data.average)}</strong>
          <small>per paid order</small>
        </div>
        <button type="button" className="so-kpi is-action" onClick={() => onOpenOrders?.('check')} disabled={!data.waitingCount}>
          <span className="so-kpi-label"><Hourglass size={15} aria-hidden="true" /> Waiting for payment</span>
          <strong>{cedis(data.waitingTotal)}</strong>
          <small>{data.waitingCount ? `${data.waitingCount} order${data.waitingCount === 1 ? '' : 's'} to check →` : 'All payments checked'}</small>
        </button>
      </div>

      <div className="so-grid">
        <figure className="so-card">
          <figcaption>
            <h3>Paid sales per day</h3>
            <span>GH₵, last {days} days</span>
          </figcaption>
          {data.count === 0 ? (
            <p className="so-empty">No paid orders in the last {days} days yet. Sales show here once payments are marked paid.</p>
          ) : (
            <div className="so-chart" role="img" aria-label={`Paid sales per day over the last ${days} days, ${cedis(data.sales)} in total`}>
              <ResponsiveContainer width="100%" height="100%">
                <AreaChart data={data.series} margin={{ top: 8, right: 8, left: 0, bottom: 0 }}>
                  <defs>
                    <linearGradient id="soFill" x1="0" y1="0" x2="0" y2="1">
                      <stop offset="0%" stopColor="#d4af5a" stopOpacity={0.45} />
                      <stop offset="100%" stopColor="#d4af5a" stopOpacity={0.02} />
                    </linearGradient>
                  </defs>
                  <CartesianGrid vertical={false} stroke="#ece5d8" />
                  <XAxis dataKey="day" tickFormatter={shortDay} tick={{ fontSize: 11, fill: '#8a8072' }} tickLine={false} axisLine={false} minTickGap={24} />
                  <YAxis tickFormatter={(v) => (v >= 1000 ? `${Math.round(v / 100) / 10}k` : v)} tick={{ fontSize: 11, fill: '#8a8072' }} tickLine={false} axisLine={false} width={40} />
                  <Tooltip content={<ChartTip />} cursor={{ stroke: '#b8913a', strokeDasharray: '3 4' }} />
                  <Area type="monotone" dataKey="sales" stroke="#8a6a22" strokeWidth={2} fill="url(#soFill)" activeDot={{ r: 4, fill: '#17140f', stroke: '#d4af5a', strokeWidth: 2 }} isAnimationActive={false} />
                </AreaChart>
              </ResponsiveContainer>
            </div>
          )}
        </figure>

        <figure className="so-card">
          <figcaption>
            <h3>Best sellers</h3>
            <span>by money taken</span>
          </figcaption>
          {data.top.length === 0 ? (
            <p className="so-empty">Best sellers appear once orders are paid.</p>
          ) : (
            <ol className="so-bars">
              {data.top.map((p) => (
                <li key={p.name}>
                  <span className="so-bar-name" title={p.name}>{p.name}</span>
                  <span className="so-bar-value">{cedis(p.revenue)}</span>
                  <span className="so-bar-track" aria-hidden="true"><span style={{ width: `${Math.max(4, (p.revenue / best) * 100)}%` }} /></span>
                  <small>{p.qty} sold</small>
                </li>
              ))}
            </ol>
          )}
        </figure>
      </div>
    </section>
  );
};

export default SalesOverview;
