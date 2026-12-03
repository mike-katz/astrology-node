const db = require('../db');

function getIstDateStr(dateInput) {
    const d = dateInput ? new Date(dateInput) : new Date();
    const parts = new Intl.DateTimeFormat('en-CA', {
        timeZone: 'Asia/Kolkata',
        year: 'numeric',
        month: '2-digit',
        day: '2-digit',
    }).formatToParts(d);
    const map = {};
    parts.forEach((p) => {
        if (p.type !== 'literal') map[p.type] = p.value;
    });
    return `${map.year}-${map.month}-${map.day}`;
}

function formatDateOnly(value) {
    if (!value) return null;
    if (typeof value === 'string') return value.slice(0, 10);
    return getIstDateStr(value);
}

function daysBetween(fromStr, toStr) {
    if (!fromStr || !toStr) return null;
    const a = new Date(`${fromStr}T00:00:00+05:30`);
    const b = new Date(`${toStr}T00:00:00+05:30`);
    return Math.round((b - a) / 86400000);
}

function normalizeType(value) {
    return String(value || '')
        .toLowerCase()
        .replace(/[^\p{L}\p{N}\s]/gu, ' ')
        .replace(/\s+/g, ' ')
        .trim();
}

function parseJson(value, fallback) {
    if (value == null) return fallback;
    if (typeof value === 'object') return value;
    try {
        return JSON.parse(value);
    } catch (e) {
        return fallback;
    }
}

function parseActivity(value) {
    const parsed = parseJson(value, []);
    return Array.isArray(parsed) ? parsed.map((item) => String(item || '').trim()).filter(Boolean) : [];
}

function getStreakRewards(settings) {
    const arr = parseJson(settings?.coin_streak_rewards, []);
    if (Array.isArray(arr) && arr.length) {
        return arr.map((item) => ({
            days: Number(item?.days),
            coins: Number(item?.coins || item?.coin || 0),
        })).filter((item) => item.days > 0 && item.coins > 0);
    }
    return [
        { days: 3, coins: 50 },
        { days: 7, coins: 100 },
        { days: 30, coins: 500 },
    ];
}

function taskCoin(task) {
    const n = Number(task?.coin ?? task?.coins ?? 0);
    return Number.isFinite(n) && n > 0 ? n : 0;
}

function isAllTitle(value) {
    return normalizeType(value) === 'all';
}

async function loadCoinTasks(trx = db) {
    const rows = await trx('astro_coin_task').select('*').orderBy('id', 'asc');
    return rows.filter((row) => {
        if (row.deleted_at) return false;
        if (row.status === false || row.status === 0) return false;
        if (isAllTitle(row.title)) return false;
        return true;
    });
}

function findTaskByType(tasks, type) {
    const key = normalizeType(type);
    if (!key) return null;
    return tasks.find((task) => {
        const title = normalizeType(task.title);
        return title === key || title.includes(key) || key.includes(title);
    }) || null;
}

function activityHasTitle(activity, title) {
    const key = normalizeType(title);
    return activity.some((done) => done === title || normalizeType(done) === key);
}

async function creditUserCoin(userId, type) {
    if (!normalizeType(type)) {
        const err = new Error('Type is required.');
        err.status = 400;
        throw err;
    }

    const today = getIstDateStr();
    return db.transaction(async (trx) => {
        const tasks = await loadCoinTasks(trx);
        const task = findTaskByType(tasks, type);
        if (!task) {
            const err = new Error('Invalid type.');
            err.status = 400;
            throw err;
        }

        const activityKey = String(task.title).trim();
        const reward = taskCoin(task);
        if (!reward) {
            const err = new Error('Coin not found for this type.');
            err.status = 400;
            throw err;
        }

        const row = await trx('usercoins').where({ user_id: userId }).forUpdate().first();
        const user = await trx('users').where({ id: userId }).forUpdate().select('id', 'coin').first();
        if (!user) {
            const err = new Error('User not found.');
            err.status = 400;
            throw err;
        }

        let days = Number(row?.days || 0);
        let freeze = Number(row?.freeze || 0);
        let activity = parseActivity(row?.activity).filter((item) => !isAllTitle(item));
        const lastDate = formatDateOnly(row?.date);
        const diff = daysBetween(lastDate, today);
        let addStreakBonus = false;

        if (!row || diff == null) {
            days = 1;
            activity = [];
        } else if (diff === 0) {
            if (activityHasTitle(activity, activityKey)) {
                return {
                    awarded: 0,
                    already: true,
                    type: activityKey,
                    coin: Number(user.coin || 0),
                    days,
                    freeze,
                    activity,
                };
            }
        } else {
            const missed = diff - 1;
            if (missed === 0) {
                days += 1;
                activity = [];
                addStreakBonus = true;
            } else if (freeze >= missed) {
                freeze -= missed;
                days += 1;
                activity = [];
                addStreakBonus = true;
            } else {
                days = 1;
                activity = [];
            }
        }

        activity.push(activityKey);

        const settings = await trx('settings').first();
        const dailyMax = Number(settings?.coin_daily_max || 60);
        const allBonus = Number(settings?.coin_all_activity_bonus || 10);
        const uniqueCompletable = [...new Set(tasks.map((item) => String(item.title || '').trim()).filter((title) => title && !isAllTitle(title)))];

        let activityGain = reward;
        let appliedAllBonus = false;
        if (
            uniqueCompletable.length > 0
            && uniqueCompletable.every((title) => activityHasTitle(activity, title))
        ) {
            activityGain += allBonus;
            appliedAllBonus = true;
        }

        const todayActivityTotal = activity
            .reduce((sum, key) => {
                if (key === activityKey) return sum + reward;
                return sum + taskCoin(findTaskByType(tasks, key));
            }, 0) + (appliedAllBonus ? allBonus : 0);

        if (todayActivityTotal > dailyMax) {
            activityGain = Math.max(activityGain - (todayActivityTotal - dailyMax), 0);
        }

        let streakGain = 0;
        if (addStreakBonus) {
            const streak = getStreakRewards(settings).find((item) => item.days === days);
            if (streak) streakGain = streak.coins;
        }

        const gain = activityGain + streakGain;
        const now = new Date();
        const payload = {
            date: today,
            days,
            freeze,
            activity: JSON.stringify(activity),
            updated_at: now,
        };

        if (!row) {
            await trx('usercoins').insert({
                user_id: userId,
                ...payload,
                created_at: now,
            });
        } else {
            await trx('usercoins').where({ user_id: userId }).update(payload);
        }

        if (gain > 0) {
            await trx('users').where({ id: userId }).increment('coin', gain);
        }

        return {
            awarded: gain,
            already: false,
            type: activityKey,
            coin: Number(user.coin || 0) + gain,
            days,
            freeze,
            activity,
        };
    });
}

function getScratchPrizes(settings) {
    const raw = parseJson(settings?.scratch_card_rewards, [10, 20, 50]);
    const list = Array.isArray(raw) ? raw : [];
    const prizes = [];
    for (const item of list) {
        if (item == null) continue;
        if (typeof item === 'number' || (typeof item === 'string' && /^\d+$/.test(item.trim()))) {
            const coins = Math.round(Number(item));
            if (coins > 0) prizes.push({ is_coin: true, value: coins });
            continue;
        }
        if (typeof item === 'string' && item.trim().toLowerCase() === 'freeze') {
            prizes.push({ is_coin: false, value: 1 });
            continue;
        }
        if (typeof item === 'object') {
            const type = String(item.type || item.prize || '').toLowerCase();
            if (type === 'freeze' || item.freeze === true) {
                const freeze = Math.round(Number(item.value || item.freeze || 1));
                if (freeze > 0) prizes.push({ is_coin: false, value: freeze });
                continue;
            }
            const coins = Math.round(Number(item.coins ?? item.coin ?? item.value));
            if (coins > 0) prizes.push({ is_coin: true, value: coins });
        }
    }
    return prizes.length ? prizes : [
        { is_coin: true, value: 10 },
        { is_coin: true, value: 20 },
        { is_coin: true, value: 50 },
    ];
}

function parseScratchIsCoin(input) {
    if (input === true || input === 'true' || input === 1 || input === '1') return true;
    if (input === false || input === 'false' || input === 0 || input === '0') return false;
    return null;
}

async function claimScratchCard(userId, payload = {}) {
    const isCoin = parseScratchIsCoin(payload?.is_coin);
    if (isCoin == null) {
        const err = new Error('is_coin is required.');
        err.status = 400;
        throw err;
    }
    if (payload?.value == null || payload?.value === '') {
        const err = new Error('Value is required.');
        err.status = 400;
        throw err;
    }

    const today = getIstDateStr();
    return db.transaction(async (trx) => {
        const user = await trx('users').where({ id: userId }).forUpdate().select('id', 'coin').first();
        if (!user) {
            const err = new Error('User not found.');
            err.status = 400;
            throw err;
        }

        const row = await trx('usercoins').where({ user_id: userId }).forUpdate().first();
        if (formatDateOnly(row?.scratch_date) === today) {
            return {
                already: true,
                is_coin: null,
                value: 0,
                coin: Number(user.coin || 0),
                freeze: Number(row?.freeze || 0),
                scratch_date: today,
            };
        }

        const settings = await trx('settings').select('scratch_card_rewards').first();
        const prizes = getScratchPrizes(settings);
        const now = new Date();
        let freeze = Number(row?.freeze || 0);
        let coin = Number(user.coin || 0);
        let value = Math.round(Number(payload.value));

        if (isCoin) {
            // { is_coin: true, value: 10 } → must exist in settings.scratch_card_rewards
            const prize = prizes.find((p) => p.is_coin && Number(p.value) === value);
            if (!prize) {
                const err = new Error('Invalid scratch card value.');
                err.status = 400;
                throw err;
            }
            value = Number(prize.value);
            await trx('users').where({ id: userId }).increment('coin', value);
            coin += value;
        } else {
            // { is_coin: false, value: 0 } → increment freeze count
            const freezePrize = prizes.find((p) => !p.is_coin);
            const freezeAdd = freezePrize ? Number(freezePrize.value) || 1 : 1;
            value = 0;
            freeze += freezeAdd;
        }

        if (!row) {
            await trx('usercoins').insert({
                user_id: userId,
                date: null,
                days: 0,
                freeze,
                activity: JSON.stringify([]),
                scratch_date: today,
                created_at: now,
                updated_at: now,
            });
        } else {
            await trx('usercoins').where({ user_id: userId }).update({
                freeze,
                scratch_date: today,
                updated_at: now,
            });
        }

        return {
            already: false,
            is_coin: isCoin,
            value,
            coin,
            freeze,
            scratch_date: today,
        };
    });
}

module.exports = { creditUserCoin, claimScratchCard, getIstDateStr, formatDateOnly, daysBetween };
