// shared/canonization.js
// Módulo compartido de canonización para bot.js y backend.js

function normalizeParleValue(value) {
    const match = String(value || '').trim().match(/^(\d{2})\s*x\s*(\d{2})$/i);
    if (!match) return null;
    return [match[1], match[2]].sort().join('x');
}

function canonizeItems(items, betType) {
    const set = new Set();
    for (const item of items) {
        let canon = item.numero;
        if (betType === 'parle') {
            canon = normalizeParleValue(canon);
            if (canon === null) continue;
        }
        set.add(String(canon));
    }
    return set;
}

function canonizeItemsWithCurrency(items, betType) {
    // Para intersección que respeta moneda
    const map = new Map(); // canon -> {cup: true, usd: true}
    for (const item of items) {
        let canon = item.numero;
        if (betType === 'parle') canon = normalizeParleValue(canon);
        if (betType === 'parle' && canon === null) continue;
        const key = String(canon);
        if (!map.has(key)) map.set(key, { cup: false, usd: false });
        const entry = map.get(key);
        if (item.cup > 0 || item.currency === 'CUP') entry.cup = true;
        if (item.usd > 0 || item.currency === 'USD') entry.usd = true;
    }
    return map;
}

function canonizeItemsForCrossResolution(items, betType) {
    // Para buildCrossResolvedMessage: agrupa por canon y moneda
    const cupNums = new Set();
    const usdNums = new Set();
    for (const item of items) {
        let canon = item.numero;
        if (betType === 'parle') canon = normalizeParleValue(canon);
        if (betType === 'parle' && canon === null) continue;
        const key = String(canon);
        const itemCup = item.cup !== undefined ? parseFloat(item.cup) : (item.currency === 'CUP' ? parseFloat(item.amount) : 0);
        const itemUsd = item.usd !== undefined ? parseFloat(item.usd) : (item.currency === 'USD' ? parseFloat(item.amount) : 0);
        if (itemCup > 0) cupNums.add(canon);
        if (itemUsd > 0) usdNums.add(canon);
    }
    return { cupNums, usdNums };
}

function setsIntersect(a, b) {
    if (!a || !b) return false;
    const small = a.size <= b.size ? a : b;
    const large = a.size <= b.size ? b : a;
    for (const x of small) {
        if (large.has(x)) return true;
    }
    return false;
}

module.exports = { 
    normalizeParleValue, 
    canonizeItems, 
    canonizeItemsWithCurrency,
    canonizeItemsForCrossResolution,
    setsIntersect
};