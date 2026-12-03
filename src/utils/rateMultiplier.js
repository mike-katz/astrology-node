const db = require('../db');

const DEFAULT_SLABS = [
    { min: 500, max: 1000, multiplier: 1.2 },
    { min: 1000, max: 5000, multiplier: 1.5 },
    { min: 5000, max: 10000, multiplier: 2 },
];

function parseSlabs(raw) {
    let slabs = raw;
    if (typeof slabs === 'string') {
        try {
            slabs = JSON.parse(slabs);
        } catch (_) {
            return DEFAULT_SLABS;
        }
    }
    if (!Array.isArray(slabs) || slabs.length === 0) return DEFAULT_SLABS;
    return slabs
        .map((s) => ({
            min: Number(s?.min),
            max: Number(s?.max),
            multiplier: Number(s?.multiplier),
        }))
        .filter((s) => Number.isFinite(s.min) && Number.isFinite(s.max) && Number.isFinite(s.multiplier) && s.multiplier > 0)
        .sort((a, b) => a.min - b.min || a.max - b.max);
}

/** users.rate_multiplier_enabled — false/0 → do not apply multiplier (treat as 1x). */
function isRateMultiplierEnabled(flagOrUser) {
    const flag = flagOrUser && typeof flagOrUser === 'object'
        ? flagOrUser.rate_multiplier_enabled
        : flagOrUser;
    if (flag === false || flag === 'false' || flag === 0 || flag === '0') return false;
    return true;
}

/**
 * Effective user rate multiplier.
 * If user object has rate_multiplier_enabled=false → always 1.
 */
function getUserRateMultiplier(userOrValue) {
    if (userOrValue && typeof userOrValue === 'object') {
        if (!isRateMultiplierEnabled(userOrValue)) return 1;
        const m = Number(userOrValue.rate_multiplier == null ? 1 : userOrValue.rate_multiplier);
        return Number.isFinite(m) && m > 0 ? m : 1;
    }
    const m = Number(userOrValue == null ? 1 : userOrValue);
    return Number.isFinite(m) && m > 0 ? m : 1;
}

function applyRateMultiplier(amount, multiplier) {
    const m = getUserRateMultiplier(multiplier);
    return Number((Number(amount || 0) * m).toFixed(2));
}

/** Pick highest matching slab multiplier for an INR amount (total_deposit + recharge). */
function getMultiplierForRechargeAmount(amountInr, slabsInput) {
    const amount = Number(amountInr || 0);
    if (!Number.isFinite(amount) || amount <= 0) return 1;
    const slabs = parseSlabs(slabsInput);
    let best = 1;
    for (const slab of slabs) {
        if (amount >= slab.min && amount <= slab.max) {
            best = Math.max(best, slab.multiplier);
        }
    }
    return best;
}

/**
 * Upgrade user rate_multiplier from (total_deposit + current recharge amount INR).
 * Call before addUserTotalDeposit so current payment is not double-counted.
 * Never decreases.
 * @returns {Promise<number>} final multiplier
 */
async function upgradeUserRateMultiplier(userId, rechargeAmountInr, trx = db) {
    const settings = await trx('settings').select('rate_multiplier_slabs').first();
    const user = await trx('users').where({ id: userId }).select('id', 'rate_multiplier', 'total_deposit').first();
    if (!user) return 1;
    const slabAmount = Number(user.total_deposit || 0) + Number(rechargeAmountInr || 0);
    const next = getMultiplierForRechargeAmount(slabAmount, settings?.rate_multiplier_slabs);
    const current = getUserRateMultiplier(user);
    const finalMultiplier = Math.max(current, next);
    if (finalMultiplier !== current) {
        await trx('users').where({ id: userId }).update({ rate_multiplier: finalMultiplier });
    }
    return finalMultiplier;
}

module.exports = {
    DEFAULT_SLABS,
    parseSlabs,
    isRateMultiplierEnabled,
    getUserRateMultiplier,
    applyRateMultiplier,
    getMultiplierForRechargeAmount,
    upgradeUserRateMultiplier,
};
