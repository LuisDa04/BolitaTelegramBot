# Análisis Exhaustivo del Flujo de Resolución Cruzada Web ↔ Bot

## Resumen Ejecutivo

El sistema implementa una **resolución cruzada bidireccional** entre la Web-App y el Bot de Telegram para evitar carreras de condiciones (race conditions) cuando un usuario apuesta simultáneamente en ambos canales. El flujo fue corregido recientemente para que, cuando la Web completa **parcialmente** una apuesta multi-número del Bot, el modal del Bot se **actualice** (en lugar de eliminarse) para mostrar solo los números restantes con sus montos admisibles.

---

## 1. Arquitectura de Resolución Cruzada

### 1.1 Mapas Globales de Canones Resueltos

Ambos archivos (`bot.js` y `backend.js`) inicializan dos mapas globales:

```javascript
// En ambos archivos
if (!global.resolvedWebCanon) global.resolvedWebCanon = new Map();
if (!global.resolvedBotCanon) global.resolvedBotCanon = new Map();
```

**Estructura de entrada:**
```javascript
{
  canonSet: Set<string>,     // Números canónicos (normalizados por tipo)
  betType: string,           // 'fijo' | 'corridos' | 'centena' | 'parle'
  sessionId: string,         // ID de la sesión de juego
  lottery: string,           // 'Florida' | 'Georgia' | 'Nueva York'
  at: number                 // Timestamp (Date.now()) para TTL de 5 min
}
```

**TTL:** 5 minutos (`5 * 60 * 1000 ms`). Las entradas stale se ignoran y limpian.

### 1.2 Funciones de Canonización (Clave para Intersección)

| Función | Archivo | Diferencia clave |
|---------|---------|------------------|
| `canonizeItemsSet(items, betType)` | `backend.js` | Usa `normalizeParleValue` del backend |
| `canonizeItemsSetBot(items, betType)` | `bot.js` | Usa `normalizeParleValue` del bot (idéntica lógica) |

**Normalización por tipo:**
- **fijo / corridos / centena**: `String(item.numero).trim()`
- **parle**: `normalizeParleValue(item.numero)` → ordena los dos pares: `"12x34"` → `"12x34"`, `"34x12"` → `"12x34"`

**`normalizeParleValue` (idéntica en ambos archivos):**
```javascript
function normalizeParleValue(value) {
    const match = String(value || '').trim().match(/^(\d{2})\s*x\s*(\d{2})$/i);
    if (!match) return null;
    return [match[1], match[2]].sort().join('x');
}
```

### 1.3 Funciones de Intersección

```javascript
// backend.js
function setsIntersect(a, b) { /* ... */ }

// bot.js (idéntica)
function setsIntersectBot(a, b) { /* ... */ }
```

---

## 2. Flujo Bot → Web (El Corregido)

### 2.1 Punto de Entrada: Web registra apuesta (`backend.js` → `/api/bets`)

Cuando la Web registra una apuesta exitosa (líneas ~3470-3480, ~3570-3580, ~3597-3602):

```javascript
const cweb = canonizeItemsSet(parsed.items, betType);
if (cweb.size > 0) {
    global.resolvedWebCanon.set(Number(userId), { 
        canonSet: cweb, betType, sessionId, lottery, at: Date.now() 
    });
    await killBotPendingsByCanon(userId, cweb, sessionId, betType, lottery);
}
```

### 2.2 `killBotPendingsByCanon` (backend.js:152-220) — **NÚCLEO DEL FIX**

Esta función itera sobre `botRef.pendingLimitModals` (Map del bot) y para cada modal del mismo usuario:

1. **Filtros de contexto** (líneas 166-168):
   ```javascript
   if (lottery && entry.lottery !== lottery) continue;
   if (betType && entry.betType !== betType) continue;
   ```
   → **Respeta lotería y tipo de apuesta distintos**

2. **Intersección canónica** (línea 171):
   ```javascript
   if (setsIntersect(canonSet, entryCanon)) { ... }
   ```

3. **Cálculo de números restantes** (línea 173):
   ```javascript
   const remainingCanon = new Set([...entryCanon].filter(x => !canonSet.has(x)));
   ```

4. **Dos ramas:**
   - **`remainingCanon.size === 0`** → Web completó TODOS los números → `editMessageToCompleted` + `delete` modal
   - **`remainingCanon.size > 0`** → Web completó PARTE → `updateBotModalToRemaining` ← **NUEVO COMPORTAMIENTO**

### 2.3 `updateBotModalToRemaining` (backend.js:232-338) — **NUEVA FUNCIÓN**

**Entradas:**
- `remainingCanon`: Set con números que faltan por apostar
- `entry`: Entrada del modal original (tiene `type: 'bet_override' | 'bet_maxed'`)
- `sessionId`, `uidNum`, `modalKey`

**Lógica:**
1. Busca la sesión del bot (`sessionId:uidNum` o `uidNum:uidNum`)
2. Identifica el override correcto: `pendingBetOverride` o `pendingMaxedOverride`
3. **Filtra items** manteniendo solo los números en `remainingCanon` (líneas 257-262)
4. **Actualiza override en sesión** + `pendingLimitModals.entry.canon`
5. **Recalcula texto del modal** según tipo:
   - **`bet_override`**: `admissibleLinesForNumbers(filteredItems, ...)` → muestra montos admisibles
   - **`bet_maxed`**: Filtra `maxedExceeders` a solo `remainingCanon` → `maxedNoticeText` o fallback a límite
6. **Edita mensaje en Telegram** con botones actualizados

**Edge case manejado:** Si `filteredItems.length === 0` → elimina modal (líneas 264-273)

---

## 3. Flujo Web → Bot (Ya Funcionaba)

### 3.1 Punto de Entrada: Bot registra apuesta (`bot.js` → `placeBetAndConfirm` ~línea 2590)

```javascript
const cbot = canonizeItemsSetBot(items || [], betType);
if (cbot.size > 0) {
    global.resolvedBotCanon.set(Number(uid), { 
        canonSet: cbot, betType, sessionId: playSessionId, lottery: session?.lottery || null, at: Date.now() 
    });
    // Notificar al web para invalide su modal
    bot.killBotPendingsByCanon(uid, cbot, playSessionId, betType, session?.lottery || null);
}
```

### 3.2 Bot verifica intersección al confirmar modales

En **4 handlers** (`bet_override_accept`, `bet_override_reject`, `bet_maxed_accept`, `bet_maxed_abort`), líneas ~3778, ~3979, ~4079, ~4202:

```javascript
const overrideCheck = ctx.session?.pendingBetOverride; // o pendingMaxedOverride
const c = canonizeItemsSetBot(overrideCheck.items, overrideCheck.betType);
const rw = global.resolvedWebCanon?.get(Number(uid));
const isStale = rw && (Date.now() - (rw.at || 0)) > 5 * 60 * 1000;

if (rw?.canonSet && !isStale && setsIntersectBot(c, rw.canonSet)
    && rw.lottery === overrideCheck.lottery && rw.betType === overrideCheck.betType) {
    // Web ya resolvió esta intersección
    global.resolvedWebCanon?.delete(Number(uid));
    // Limpiar estado del bot
    const msg = buildCrossResolvedMessage(overrideCheck.items, overrideCheck.betType, overrideCheck.exceedData, rw.canonSet);
    await ctx.reply(msg, getMainKeyboard(ctx));
    return;
}
```

### 3.3 `buildCrossResolvedMessage` (bot.js:2331-2392)

Construye mensaje específico: *"❌ El número XX ya fue apostado a su máximo permitido de X.XX CUP/USD."* usando solo los números que intersectan.

---

## 4. Matriz de Casos de Prueba

### 4.1 Casos de Flujo Bot → Web (El Corregido)

| # | Tipo Apuesta | Moneda(s) | Cant. Números | Escenario Web | Resultado Esperado |
|---|--------------|-----------|---------------|---------------|-------------------|
| 1 | fijo | CUP | 1 | Completa el único | Modal se elimina ✅ |
| 2 | fijo | CUP | 3 | Completa 1 de 3 | Modal se ACTUALIZA con 2 restantes ✅ |
| 3 | fijo | CUP | 3 | Completa 2 de 3 | Modal se ACTUALIZA con 1 restante ✅ |
| 4 | fijo | CUP | 3 | Completa 3 de 3 | Modal se elimina ✅ |
| 5 | fijo | USD | 2 | Completa 1 de 2 | Modal se ACTUALIZA ✅ |
| 6 | fijo | CUP+USD | 2 (1 c/u) | Completa solo CUP | Modal se ACTUALIZA con USD ✅ |
| 7 | corridos | CUP | 5 | Completa 3 | Modal se ACTUALIZA con 2 ✅ |
| 8 | centena | CUP | 2 | Completa 1 | Modal se ACTUALIZA (singular "la") ✅ |
| 9 | parle | CUP | 3 | Completa 1 | Modal se ACTUALIZA ✅ |
| 10 | parle | CUP | 2 | Formato "12x34" vs "34x12" | Normalizan igual → intersectan ✅ |
| 11 | fijo | CUP | 2 | Web apuesta números NO en modal | No afecta al modal ✅ |
| 12 | fijo | CUP | 1 | Monto exacto al máximo (1000 CUP) | Intersección correcta ✅ |
| 13 | fijo | CUP | 1 | Monto excede máximo | Web recorta → modal actualiza con admisible ✅ |

### 4.2 Casos de Flujo Web → Bot

| # | Escenario | Resultado Esperado |
|---|-----------|-------------------|
| 14 | Web apuesta primero, bot intenta lo mismo | Bot detecta intersección → muestra mensaje "ya completada desde Web" ✅ |
| 15 | Web apuesta parcialmente, bot completa resto | Bot recalcula límites frescos → registra lo restante ✅ |
| 16 | Bot tiene modal `bet_override`, web resuelve | `bet_override_accept/reject` detecta → mensaje cross-resolved ✅ |
| 17 | Bot tiene modal `bet_maxed`, web resuelve | `bet_maxed_accept/abort` detecta → mensaje cross-resolved ✅ |

### 4.3 Edge Cases Críticos de Aislamiento (NO deben intersectarse)

| # | Caso | Verificación en Código |
|---|------|------------------------|
| 18 | Mismo número, **diferente lotería** (Georgia vs Florida) | `killBotPendingsByCanon` línea 167: `entry.lottery !== lottery` → continue ✅ |
| 19 | Mismo número, **diferente betType** (fijo vs corridos) | Línea 168: `entry.betType !== betType` → continue ✅ |
| 20 | Mismo número, **diferente moneda** (CUP vs USD) | Canon incluye moneda implícita por item; intersección por canon + filtro moneda en `buildCrossResolvedMessage` ✅ |
| 21 | Mismo número, **diferente sessionId** | `sessionId` pasado a `killBotPendingsByCanon` y verificado en modal entry ✅ |
| 22 | **Parle**: "12x34" vs "34x12" | `normalizeParleValue` ordena → ambos "12x34" ✅ |
| 23 | **Parle**: "12-34" vs "12x34" | Solo formato con 'x' válido; "12-34" no parsea → no intersecta (correcto) ✅ |
| 24 | **Múltiples monedas misma jugada** | Items separados por moneda; canon por número; mensaje agrupa por moneda ✅ |
| 25 | **Montos exactos al límite** (1000 CUP) | `validateBetLimits` usa `>` no `>=` → exacto no excede ✅ |

---

## 5. Hallazgos y Análisis de Riesgos

### 5.1 ✅ Funcionan Correctamente

1. **Canonización consistente**: `normalizeParleValue` idéntica en ambos archivos; ordena pares para parle.
2. **Filtros de contexto**: `killBotPendingsByCanon` respeta `lottery`, `betType`, `sessionId`.
3. **TTL 5 min**: Entradas stale se limpian y no bloquean.
4. **Actualización vs eliminación**: `updateBotModalToRemaining` maneja ambos casos.
5. **Recálculo de montos admisibles**: Usa `admissibleLinesForNumbers` con `exceedData` fresco.
6. **Doble modal support**: `bet_override` y `bet_maxed` ambos actualizados.
7. **Race condition handling**: Re-validación contra BD antes de registrar (`checkExistingBetLimits`).
8. **Limpieza de estado**: `resolvedWebCanon`/`resolvedBotCanon` se borran tras uso.

### 5.2 ⚠️ Riesgos / Edge Cases No Cubiertos / Mejorables

#### **R1: `updateBotModalToRemaining` requiere `sessionId` (línea 235)**
```javascript
if (!sessionId) return; // Silently returns without updating
```
- **Riesgo**: Si el modal del bot no tiene `sessionId` válido (p.ej. sesión expirada), el modal no se actualiza ni elimina → queda "fantasma".
- **Mitigación**: El modal original siempre tiene `sessionId` al crearse. Pero si la sesión de juego cerró, `sessionId` podría ser inválido.

#### **R2: `closeBotLimitModal` usa clave simple `uidNum` (línea 3194)**
```javascript
const pending = botRef.pendingLimitModals.get(uidNum);
```
- **Riesgo**: `pendingLimitModals` en el bot usa `uid` como clave (línea 8074, 8084, 8101, 8121, 8151), pero **un usuario puede tener múltiples modales pendientes** (diferentes loterías/tipos/sesiones). `get(uidNum)` solo obtiene **uno**.
- **Impacto**: Si hay modales en Florida-fijo y Georgia-fijo, `closeBotLimitModal` solo cierra el último guardado.
- **Evidencia**: En `bot.js` línea 8074+: `bot.pendingLimitModals.set(uid, { ... })` — clave es `uid`, no clave compuesta.

#### **R3: `pendingLimitModals` en bot.js no tiene clave compuesta**
- **Actual**: `Map<uid, Entry>` — un solo modal por usuario.
- **Debería ser**: `Map<"${uid}:${sessionId}:${betType}:${lottery}", Entry>` o similar.
- **Impacto real**: Bajo (usuarios rara vez tienen modales simultáneos en distinta lotería/tipo), pero posible.

#### **R4: `canonizeItemsSetBot` vs `canonizeItemsSet` — duplicación de código**
- Ambos archivos tienen su propia copia. Si divergen, intersección falla.
- **Recomendación**: Extraer a módulo compartido o al menos testear equivalencia.

#### **R5: `buildCrossResolvedMessage` usa `exceedData` del bot, no fresco de BD**
- Líneas 2382, 2386: `exceedData.maxCup`, `exceedData.maxUsd` vienen del modal original.
- Si el máximo cambió en BD (admin lo modificó), el mensaje muestra el máximo **antiguo**.
- **Bajo impacto**: Los máximos cambian rara vez.

#### **R6: `maxedExceeders` en `updateBotModalToRemaining` filtra por `remainingCanon` pero usa `override.exceedData` original (línea 297)**
```javascript
const maxed = maxedExceeders(override.exceedData, null);
// Luego filtra:
const filteredMaxed = { cup: maxed.cup.filter(n => remainingCanon.has(String(n))), ... }
```
- **Correcto**: Filtra los números maxed a solo los restantes.
- **Pero**: `override.exceedData.existingTotals` puede estar desactualizado (la web apostó). Sin embargo, el modal ya se está actualizando porque la web resolvió, así que los números maxed que la web completó ya no están en `remainingCanon`.

#### **R7: No hay limpieza periódica de `resolvedWebCanon`/`resolvedBotCanon`**
- Solo se limpian al consumir (`delete`) o al detectar stale (`isStale`).
- Si un usuario nunca vuelve a apostar, las entradas quedan en memoria indefinidamente.
- **Mitigación**: TTL 5 min + verificación `isStale` al leer. Memoria trivial (una entrada por usuario activo).

#### **R8: `omitExceededNumbers` en bot.js (línea 2122) usa `!newItems.includes(item)`**
```javascript
const omittedItems = items.filter(item => !newItems.includes(item));
```
- **Problema**: `includes` usa referencia de objeto. Si `items` tiene objetos duplicados (mismo número, misma moneda, mismo monto), `newItems` tendrá uno y `omittedItems` detectará mal.
- **Bajo riesgo**: `parseBetLine` no genera items duplicados idénticos por referencia.

#### **R9: `admissibleLinesForNumbers` en `updateBotModalToRemaining` usa `override.exceedData` (línea 289)**
- El `exceedData` del override original puede tener `existingTotals` obsoletos (la web apostó).
- **Pero**: Los números que la web completó ya no están en `filteredItems`, así que `admissibleLinesForNumbers` solo calcula para los restantes. Los `existingTotals` obsoletos solo afectan números ya resueltos (filtrados).

#### **R10: `closeBotLimitModal` verifica `canonSet` intersección (líneas 3202-3206) PERO usa `setsIntersect` de backend**
```javascript
const cReq = ctx.canonSet instanceof Set ? ctx.canonSet : new Set(...);
const cPend = new Set(Array.isArray(pending.canon) ? pending.canon : [...pending.canon]);
if (cReq.size > 0 && cPend.size > 0 && !setsIntersect(cReq, cPend)) return;
```
- **Correcto**: No cierra modal ajeno si no hay intersección canónica.

---

## 6. Recomendaciones

### 6.1 Críticas (Deberían arreglarse)

1. **`pendingLimitModals` en bot.js → Clave compuesta**
   ```javascript
   // En lugar de:
   bot.pendingLimitModals.set(uid, entry);
   // Usar:
   const modalKey = `${uid}:${sessionId}:${betType}:${lottery}`;
   bot.pendingLimitModals.set(modalKey, entry);
   ```
   Y actualizar `killBotPendingsByCanon` (ya itera entries, OK) y `closeBotLimitModal`.

2. **Extraer canonización a módulo compartido**
   - Crear `lib/canon.js` con `canonizeItemsSet`, `normalizeParleValue`, `setsIntersect`.
   - Importar en `bot.js` y `backend.js`.

### 6.2 Mejoras (Nice to Have)

3. **Limpieza periódica de mapas globales**
   ```javascript
   setInterval(() => {
       const now = Date.now();
       for (const [k, v] of global.resolvedWebCanon) if (now - v.at > 5*60*1000) global.resolvedWebCanon.delete(k);
       for (const [k, v] of global.resolvedBotCanon) if (now - v.at > 5*60*1000) global.resolvedBotCanon.delete(k);
   }, 60000);
   ```

4. **`updateBotModalToRemaining` → fallback si `sessionId` inválido**
   - Si no encuentra sesión, al menos eliminar modal con mensaje "completada desde Web".

5. **Test unitarios para canonización e intersección**
   - Casos: parle normalización, fijo/corridos/centena, múltiples monedas, loterías distintas.

6. **Documentar invariante: `pendingLimitModals` key = uid (actual) vs compuesto (ideal)**

---

## 7. Confirmación de Casos que Funcionan

| Caso | Estado | Evidencia |
|------|--------|-----------|
| Web completa todos los números del modal bot | ✅ | `killBotPendingsByCanon` L175-178: `remainingCanon.size === 0` → `editMessageToCompleted` + `delete` |
| Web completa parte de los números | ✅ | `killBotPendingsByCanon` L179-181: `remainingCanon.size > 0` → `updateBotModalToRemaining` |
| Web apuesta números no en modal bot | ✅ | `setsIntersect` retorna false → no entra en if L171 |
| Diferente lotería | ✅ | `killBotPendingsByCanon` L167: `entry.lottery !== lottery` → continue |
| Diferente betType | ✅ | L168: `entry.betType !== betType` → continue |
| Parle normalización "12x34" = "34x12" | ✅ | `normalizeParleValue` ordena pares |
| Mismo número, distinta moneda (CUP/USD) | ✅ | Canon por número; `buildCrossResolvedMessage` agrupa por moneda (L2354-2357) |
| Modal `bet_override` actualiza | ✅ | `updateBotModalToRemaining` L287-294: usa `admissibleLinesForNumbers` |
| Modal `bet_maxed` actualiza | ✅ | L295-314: filtra `maxedExceeders` → `maxedNoticeText` |
| Bot detecta web ya resolvió (4 handlers) | ✅ | `bet_override_accept/reject`, `bet_maxed_accept/abort` todos verifican `resolvedWebCanon` |
| TTL 5 min respeta entradas stale | ✅ | `isStale = Date.now() - rw.at > 5*60*1000` en 4 lugares |
| Re-validación contra BD antes de registrar | ✅ | `checkExistingBetLimits` llamado en todos los paths de confirmación |

---

## 8. Conclusión

**El flujo de resolución cruzada está sólidamente implementado y el fix reciente (actualización de modal en lugar de eliminación) funciona correctamente para los casos principales.**

Los riesgos identificados son principalmente:
1. **Clave simple en `pendingLimitModals`** — podría causar cierre incorrecto de modales en casos multi-lotería/tipo simultáneos (poco frecuente).
2. **Duplicación de lógica de canonización** — riesgo de divergencia futura.
3. **Falta de limpieza periódica de mapas globales** — fuga de memoria menor.

**Recomendación prioritaria**: Implementar clave compuesta en `pendingLimitModals` y extraer canonización a módulo compartido antes de considerar el flujo "completo para producción sin riesgos".