const FormData = require('form-data');
const db = require('../db');
const axios = require('axios');
const { decodeJWT, convertCurrency, roundMoney } = require('../utils/decodeJWT');

require('dotenv').config();

const { deleteKey } = require('../config/redisClient');
const { uploadImageToAzure, deleteFileFromAzure } = require('../utils/azureUploader');
const { getCurrencySymbolByCurrency, getCurrencyIconByCurrency } = require('../utils/countryCurrencyMap');
const { notifyPanditsOnNewUserProfile } = require('../utils/newUserPanditNotify');
const { createUniqueReferralCode } = require('../utils/referral');
const { creditUserCoin, claimScratchCard, getIstDateStr, formatDateOnly, daysBetween } = require('../utils/userCoins');
const { getUserRateMultiplier } = require('../utils/rateMultiplier');

async function makeAvtarString(user, gender) {
    if (!user || !gender) return null;

    const firstChar = user.trim().charAt(0).toUpperCase();

    const zodiacMap = {
        aries: ['A', 'L', 'E', 'I', 'O'],
        taurus: ['B', 'V', 'U', 'W'],
        gemini: ['K', 'C', 'G'],
        cancer: ['D', 'H'],
        leo: ['M', 'T'],
        virgo: ['P', 'N'],
        libra: ['R', 'T'],
        scorpio: ['N', 'Y'],
        sagittarius: ['F', 'D', 'P'],
        capricorn: ['K', 'J'],
        aquarius: ['G', 'S'],
        pisces: ['Z', 'C', 'L']
    };

    let zodiac = 'aries'; // default fallback

    for (const [sign, letters] of Object.entries(zodiacMap)) {
        if (letters.includes(firstChar)) {
            zodiac = sign;
            break;
        }
    }

    const genderMap = {
        male: 'm',
        female: 'f',
        other: 'o'
    };

    const genderKey = genderMap[gender.toLowerCase()] || 'o';

    const random = Math.floor(Math.random() * 3) + 1;
    return `${zodiac}_${genderKey}_${random}`;
}

async function getProfile(req, res) {
    const user = await db('users')
        .where('id', req?.userId)
        .first();
    if (!user) return res.status(400).json({ success: false, message: 'Please enter correct user.' });
    user.language = user?.language ? JSON.parse(user?.language) : [];
    user.my_interest = user?.my_interest ? JSON.parse(user?.my_interest) : [];
    const currencyCode = user?.default_currency || 'INR';
    user.balance = roundMoney(user?.balance, currencyCode);
    user.offer_amount = roundMoney(user?.offer_amount, currencyCode);
    return res.status(200).json({ success: true, data: user, message: 'Profile get Successfully' });
}

async function updateProfile(req, res) {
    try {
        const { name, gender, dob, dot = '12:00:00', birth_place, current_address, city_state_country, pincode, language, astromall_chat, live_event, my_interest, lat, lng } = req.body;

        if (!name) return res.status(400).json({ success: false, message: 'Please enter name.' });
        const user = await db('users')
            .where('id', req?.userId)
            .first();
        if (!user) return res.status(400).json({ success: false, message: 'Please enter correct user.' });
        if (language && language?.length > 5) {
            return res.status(400).json({ success: false, message: 'Max 5 language allowed.' });
        }
        if (my_interest && my_interest?.length > 5) {
            return res.status(400).json({ success: false, message: 'Max 5 interest allowed.' });
        }
        const update = {}
        if (name) {
            update.name = name
            update.avatar = await makeAvtarString(name || user?.name, gender || user?.gender)
        }
        if (gender) {
            update.gender = gender
            update.avatar = await makeAvtarString(name || user?.name, gender || user?.gender)
        }
        if (dob) {
            update.dob = dob
        }
        if (dot) {
            update.birth_time = dot
        }
        if (birth_place) {
            update.birth_place = birth_place
        }
        if (current_address) {
            update.current_address = current_address
        }
        if (city_state_country) {
            update.city_state_country = city_state_country
        }
        if (pincode) {
            update.pincode = pincode
        }
        if (lat) {
            update.lat = lat
        }
        if (lng) {
            update.lng = lng
        }
        if (language?.length > 0) {
            update.language = language ? JSON.stringify(language) : {}
        }
        if (my_interest?.length > 0) {
            update.my_interest = my_interest ? JSON.stringify(my_interest) : {}
        }
        if (astromall_chat != undefined) {
            update.astromall_chat = astromall_chat
        }
        if (live_event != undefined) {
            update.live_event = live_event
        }

        await db('users')
            .where('id', user?.id)
            .update(update);

        const isProfileExist = await db('userprofiles')
            .where({ 'user_id': req?.userId, is_first: true }).first();

        delete update.language
        delete update.my_interest
        delete update.pincode
        delete update.city_state_country
        delete update.current_address
        delete update.astromall_chat
        delete update.live_event
        delete update.avatar

        if (isProfileExist) {
            await db.transaction(async (trx) => {
                const kundli = await trx('kundlis')
                    .where({ profile_id: isProfileExist?.id })
                    .first('id');
                if (kundli) {
                    await trx('kundlis').where({ id: kundli.id }).del();
                }
                const basicKundli = await trx('basickundlis')
                    .where({ profile_id: isProfileExist?.id })
                    .first('id');

                if (basicKundli) {
                    const kid = basicKundli.id;
                    const tables = [
                        'chalit_chart',
                        'dashakundlis',
                        'divisonal_chart',
                        'kpkundlis',
                        'lagna_chart',
                        'navamsa_chart',
                        'planetkundlis',
                        'reportkundlis',
                        'sookshma_dasha',
                        'transit_chart',
                        'ashtakvargakundlis'
                    ];
                    await Promise.all(
                        tables.map(table => trx(table).where({ kundli_id: kid }).del())
                    );
                    await trx('basickundlis').where({ id: kid }).del();
                }
            });
            await db('userprofiles')
                .where('id', isProfileExist?.id)
                .update(update);
        } else {
            update.is_first = true;
            update.user_id = req.userId
            await db('userprofiles')
                .insert(update);

            try {
                const languageField = language?.length > 0
                    ? JSON.stringify(language)
                    : user?.language;
                await notifyPanditsOnNewUserProfile(
                    req.userId,
                    name || user?.name,
                    languageField
                );
            } catch (notifyErr) {
                console.error('updateProfile new-user pandit notify error:', notifyErr?.message || notifyErr);
            }
        }
        return res.status(200).json({ success: true, message: 'Profile update Successfully' });
    } catch (err) {
        console.error(err);
        res.status(500).json({ success: false, message: 'Server error' });
    }
}

async function getBalance(req, res) {
    const user = await db('users')
        .where('id', req?.userId)
        .select('balance', 'default_currency', 'permanent_currency', 'offer_amount', 'rate_multiplier', 'rate_multiplier_enabled')
        .first();
    if (!user) return res.status(400).json({ success: false, message: 'Please enter correct user.' });
    const currency = user?.default_currency
    const currencyData = await db('currency').select('currency_name', 'user_inr_rate').where({ currency_name: currency }).first();

    user.balance = convertCurrency(user?.balance, (currencyData?.user_inr_rate || 1), currency);
    user.offer_amount = roundMoney(user?.offer_amount, currency);
    const symbol = getCurrencySymbolByCurrency(currency)
    user.currency = symbol;
    user.rate_multiplier_enabled = user.rate_multiplier_enabled !== false;
    user.rate_multiplier = getUserRateMultiplier(user);

    return res.status(200).json({ success: true, data: user, message: 'Profile get Successfully' });
}

async function updateToken(req, res) {
    const { token, ios_token } = req.body;
    try {
        const order = await db('users').where({ id: req.userId }).first();
        if (!order) return res.status(400).json({ success: false, message: 'User not found.' });
        const update = {}
        if (token != undefined) {
            update.token = token
        }
        if (ios_token != undefined) {
            update.ios_token = ios_token
        }
        await db('users').where({ id: req.userId }).update(update);
        return res.status(200).json({ success: true, data: null, message: 'Update successfully' });
    } catch (err) {
        console.error(err);
        res.status(500).json({ success: false, message: 'Server error' });
    }
}

async function updateAllowNotification(req, res) {
    try {
        let { allow_notification } = req.body || {};
        if (allow_notification === undefined || allow_notification === null) {
            return res.status(400).json({ success: false, message: 'allow_notification is required.' });
        }

        if (typeof allow_notification === 'string') {
            const normalized = allow_notification.trim().toLowerCase();
            if (normalized === 'true' || normalized === '1') allow_notification = true;
            else if (normalized === 'false' || normalized === '0') allow_notification = false;
        }

        if (typeof allow_notification !== 'boolean') {
            return res.status(400).json({ success: false, message: 'allow_notification must be true or false.' });
        }

        const user = await db('users').where({ id: req.userId }).first();
        if (!user) return res.status(400).json({ success: false, message: 'User not found.' });

        await db('users').where({ id: req.userId }).update({ allow_notification });
        return res.status(200).json({
            success: true,
            data: { allow_notification },
            message: 'Notification preference updated successfully',
        });
    } catch (err) {
        console.error(err);
        res.status(500).json({ success: false, message: 'Server error' });
    }
}

async function getAllowNotification(req, res) {
    try {
        const user = await db('users')
            .select('allow_notification')
            .where({ id: req.userId })
            .first();
        if (!user) return res.status(400).json({ success: false, message: 'User not found.' });

        return res.status(200).json({
            success: true,
            data: { allow_notification: Boolean(user.allow_notification) },
            message: 'Notification preference fetched successfully',
        });
    } catch (err) {
        console.error(err);
        res.status(500).json({ success: false, message: 'Server error' });
    }
}

async function profileUpdate(req, res) {
    try {
        const order = await db('users').where({ id: req.userId }).first();
        if (!order) return res.status(400).json({ success: false, message: 'User not found.' });
        const update = {}
        const { files } = req
        if (files?.profile?.length > 0) {
            const image = await uploadImageToAzure('profile', files?.profile[0], 'upload');
            update.profile = `${process.env.AZURE_STORAGE_BASE_URL}${image?.data?.key}`;
        }
        if (order?.profile?.length > 0) {
            const dd = await deleteFileFromAzure(decodeURIComponent(order?.profile))
            // console.log("dd", dd);
        }
        await db('users').where({ id: req.userId }).update(update);
        return res.status(200).json({ success: true, data: { url: update?.profile }, message: 'Update successfully' });
    } catch (err) {
        console.error(err);
        res.status(500).json({ success: false, message: 'Server error' });
    }
}

async function deleteMyAccount(req, res) {
    try {
        await db('users').where({ id: req.userId }).update({ status: "inactive" });
        await deleteKey(`user_${req.userId}`)
        return res.status(200).json({ success: true, data: null, message: 'Update successfully' });
    }
    catch (err) {
        console.error(err);
        res.status(500).json({ success: false, message: 'Server error' });
    }
}

async function getRecharge(req, res) {
    console.log("getRecharge api called");
    try {
        const [{ count }] = await db('payments')
            .count('* as count')
            .where({ user_id: req.userId })
            .whereIn('status', ['success']);
        const rechargeNo = Number(count) + 1
        const recharges = await db('recharges')
            .whereIn('recharge_number', [1111, rechargeNo])
            .whereNull('deleted_at');
        // console.log("recharges", recharges);
        const matchedRecharge =
            recharges.find(r => r.recharge_number === rechargeNo) ||
            recharges.find(r => r.recharge_number === 1111);
        // console.log("matchedRecharge", matchedRecharge);
        if (!matchedRecharge) {
            return res.status(200).json({
                success: true,
                data: [],
                message: 'Recharge list success'
            });
        }
        const userDetail = await db('users').where({ id: Number(req.userId) }).first();

        const amounts = matchedRecharge?.amounts[userDetail?.default_currency || 'INR'] || [];
        const symbol = getCurrencySymbolByCurrency(userDetail?.default_currency || 'INR')

        const currencyDetail = await db('currency').where({ currency_name: userDetail?.default_currency || 'INR' }).first();
        let gst = roundMoney(currencyDetail?.user_tax_percentage || 0)
        let taxDetail = 'GST'
        if (userDetail?.default_currency != 'INR') {
            taxDetail = 'VAT'
        }
        return res.status(200).json({ success: true, data: { amounts, currency: symbol, gst, taxDetail }, message: 'Recharge list success' });
    }
    catch (err) {
        console.error(err);
        res.status(500).json({ success: false, message: 'Server error' });
    }
}

async function getRechargeBanner(req, res) {
    try {
        const userId = req.userId;
        console.log("getRechargeBanner api userId", userId);
        const [{ count }] = await db('payments')
            .count('* as count')
            .where({ user_id: userId })
            .whereIn('status', ['success']);
        // log
        const rechargeNo = Number(count) + 1;

        console.log("rechargeNo", rechargeNo);
        const recharges = await db('recharges')
            .whereIn('recharge_number', [rechargeNo])
            .whereNull('deleted_at');
        const matchedRecharge = recharges.find(r => r.recharge_number === rechargeNo);

        // console.log("matchedRecharge", matchedRecharge);
        // Last 5 unique orders (one per pandit, most recent first) – full order list for Flutter model


        if (!matchedRecharge) {

            const uniqueOrderRows = await db.raw(
                `SELECT id, pandit_id FROM (
                    SELECT pandit_id, id, ROW_NUMBER() OVER (PARTITION BY pandit_id ORDER BY id DESC) as rn
                    FROM orders
                    WHERE user_id = ? AND deleted_at IS NULL
                ) t WHERE rn = 1 ORDER BY id DESC LIMIT 5`,
                [userId]
            );
            const rows = uniqueOrderRows?.rows ?? uniqueOrderRows?.[0] ?? [];
            const orderIds = rows.map(r => r.id).filter(Boolean);
            const panditIds = [...new Set(rows.map(r => r.pandit_id).filter(Boolean))];

            const bannerUser = await db('users').where({ id: userId }).select('default_currency').first();
            const bannerCurrency = bannerUser?.default_currency || 'INR';

            let last_orders = [];
            if (orderIds.length > 0) {
                const orders = await db('orders').whereIn('id', orderIds).orderBy('id', 'desc');
                const orderMap = Object.fromEntries((orders || []).map(o => [o.id, o]));
                const pandits = await db('pandits').whereIn('id', panditIds).select('id', 'display_name', 'profile', 'waiting_time', 'online');
                const panditMap = Object.fromEntries((pandits || []).map(p => [p.id, p]));

                last_orders = await Promise.all(orderIds.map(async (orderId) => {
                    const order = orderMap[orderId] || {};
                    const panditId = order.pandit_id;
                    const p = panditMap[panditId] || {};

                    return {
                        id: order.id ?? null,
                        panditId: order.pandit_id ?? null,
                        userId: order.user_id ?? null,
                        orderId: order.order_id ?? null,
                        status: order.status ?? null,
                        type: order.type ?? null,
                        isAccept: order.is_accept ?? null,
                        rate: order.rate != null ? roundMoney(order.rate, bannerCurrency) : null,
                        endTime: order.end_time ? new Date(order.end_time).toISOString() : null,
                        startTime: order.start_time ? new Date(order.start_time).toISOString() : null,
                        duration: order.duration ?? null,
                        deduction: order.deduction != null ? roundMoney(order.deduction, bannerCurrency) : null,
                        deletedAt: order.deleted_at ? new Date(order.deleted_at).toISOString() : null,
                        createdAt: order.created_at ? new Date(order.created_at).toISOString() : null,
                        profileId: order.profile_id ?? null,
                        updatedAt: order.updated_at ? new Date(order.updated_at).toISOString() : null,
                        name: p.display_name ?? null,
                        profile: p.profile ?? null,
                        online: p.online,

                    };
                }));
            }
            return res.status(200).json({
                success: true,
                data: { last_orders, banner: "" },
                message: 'Recharge list success'
            });
        }
        const banner = matchedRecharge?.banner ?? '';
        return res.status(200).json({
            success: true,
            data: { banner, last_orders: [] },
            message: 'Recharge list success'
        });
    }
    catch (err) {
        console.error(err);
        res.status(500).json({ success: false, message: 'Server error' });
    }
}

async function getCookie(req, res) {
    const { language = 'en' } = req.query;
    const formData = new FormData();

    formData.append('api_key', process.env.KUNDLI_API_KEY);
    formData.append('lan', language);
    const config = {
        method: 'post',
        url: "https://astroapi-5-translator.divineapi.com/api/v2/fortune-cookie",
        headers: {
            Authorization: `Bearer ${process.env.KUNDLI_API_TOKEN}`,
            ...formData.getHeaders(),
        },
        data: formData,
    };
    // console.log("config", config);
    const response = await axios(config);
    // console.log("response", response.data);

    return res.status(200).json({ success: true, data: response?.data?.data?.prediction, message: 'Recharge list success' });
}

async function addUserCoin(req, res) {
    try {
        const type = req.body?.type || req.query?.type;
        const data = await creditUserCoin(req.userId, type);
        return res.status(200).json({
            success: true,
            data,
            message: data.already ? 'Coin already claimed for this activity today' : 'Coin added successfully',
        });
    } catch (err) {
        console.error(err);
        if (err.status === 400) {
            return res.status(400).json({ success: false, message: err.message });
        }
        res.status(500).json({ success: false, message: 'Server error' });
    }
}

async function scratchCard(req, res) {
    try {
        const data = await claimScratchCard(req.userId, {
            is_coin: req.body?.is_coin,
            value: req.body?.value,
        });
        return res.status(200).json({
            success: true,
            data,
            message: data.already ? 'Scratch card already used today' : 'Scratch card claimed successfully',
        });
    } catch (err) {
        console.error(err);
        if (err.status === 400) {
            return res.status(400).json({ success: false, message: err.message });
        }
        res.status(500).json({ success: false, message: 'Server error' });
    }
}

async function getAstroCoinTasks(req, res) {
    try {
        const data = await db('astro_coin_task')
            .where({ status: true })
            .whereNull('deleted_at')
            .whereRaw("LOWER(TRIM(title)) <> 'all'")
            .orderBy('id', 'asc');
        return res.status(200).json({
            success: true,
            data,
            message: 'Astro coin tasks fetched successfully',
        });
    } catch (err) {
        console.error(err);
        res.status(500).json({ success: false, message: 'Server error' });
    }
}

async function getUserCoins(req, res) {
    try {
        const [user, usercoins, settings] = await Promise.all([
            db('users').where({ id: req.userId }).select('coin').first(),
            db('usercoins').where({ user_id: req.userId }).first(),
            db('settings').select('coin_streak_rewards', 'coin_all_activity_bonus', 'scratch_card_rewards').first(),
        ]);
        let coin_streak_rewards = settings?.coin_streak_rewards ?? [];
        if (typeof coin_streak_rewards === 'string') {
            try { coin_streak_rewards = JSON.parse(coin_streak_rewards); } catch (e) { coin_streak_rewards = []; }
        }
        if (usercoins?.activity) {
            let activity = usercoins.activity;
            if (typeof activity === 'string') {
                try { activity = JSON.parse(activity); } catch (e) { activity = []; }
            }
            if (Array.isArray(activity)) {
                usercoins.activity = activity.filter((item) => String(item || '').trim().toLowerCase() !== 'all');
            }
        }
        if (usercoins) {
            const todayIst = getIstDateStr();
            const lastDate = formatDateOnly(usercoins.date);
            const freeze = Number(usercoins.freeze || 0);
            const days = Number(usercoins.days || 0);
            const diff = daysBetween(lastDate, todayIst);
            const keepDays = lastDate && (diff === 0 || freeze >= diff - 1);
            if (!keepDays) {
                usercoins.days = 0;
                usercoins.freeze = 0;
                await db('usercoins').where({ user_id: req.userId }).update({ days: 0, freeze: 0 });
            } else if (diff > 1 && freeze > 0) {
                usercoins.freeze = freeze - 1;
                usercoins.days = days + 1;
                if (lastDate && lastDate !== todayIst) {
                    const next = new Date(`${lastDate}T00:00:00+05:30`);
                    next.setTime(next.getTime() + 86400000);
                    usercoins.date = getIstDateStr(next);
                }
                await db('usercoins').where({ user_id: req.userId }).update({
                    freeze: usercoins.freeze,
                    days: usercoins.days,
                    date: usercoins.date,
                });
            }
        }

        return res.status(200).json({
            success: true,
            data: {
                coin: Number(user?.coin || 0),
                usercoins: usercoins || null,
                coin_streak_rewards,
                coin_all_activity_bonus: Number(settings?.coin_all_activity_bonus || 0),
                scratch_card_rewards: settings?.scratch_card_rewards || 0,
            },
            message: 'User coins fetched successfully',
        });
    } catch (err) {
        console.error(err);
        res.status(500).json({ success: false, message: 'Server error' });
    }
}

async function getCoinRedeems(req, res) {
    try {
        const user = await db('users').where({ id: req.userId }).select('id', 'default_currency').first();
        if (!user) return res.status(400).json({ success: false, message: 'User not found.' });

        const currency = user.default_currency || 'INR';
        const currencyData = await db('currency').select('user_inr_rate').where({ currency_name: currency }).first();
        const rate = currencyData?.user_inr_rate || 1;
        const symbol = getCurrencySymbolByCurrency(currency);

        const rows = await db('coin_redeems')
            .where({ status: true })
            .whereNull('deleted_at')
            .orderBy('sort_order', 'asc')
            .orderBy('coin', 'asc');

        const data = rows.map((row) => ({
            id: row.id,
            coin: Number(row.coin),
            amount: convertCurrency(row.amount, rate, currency),
            is_jackpot: Boolean(row.is_jackpot),
            currency: symbol,
        }));

        return res.status(200).json({
            success: true,
            data,
            message: 'Coin redeem list fetched successfully',
        });
    } catch (err) {
        console.error(err);
        res.status(500).json({ success: false, message: 'Server error' });
    }
}

async function redeemCoin(req, res) {
    try {
        const id = Number(req.body?.id || req.query?.id);
        if (!id) {
            return res.status(400).json({ success: false, message: 'id is required.' });
        }

        const result = await db.transaction(async (trx) => {
            const pack = await trx('coin_redeems')
                .where({ id, status: true })
                .whereNull('deleted_at')
                .first();
            if (!pack) {
                const err = new Error('Redeem pack not found.');
                err.status = 400;
                throw err;
            }

            const coinsNeeded = Number(pack.coin);
            const creditInr = Number(pack.amount);
            if (!coinsNeeded || !Number.isFinite(creditInr) || creditInr <= 0) {
                const err = new Error('Invalid redeem pack.');
                err.status = 400;
                throw err;
            }

            const user = await trx('users').where({ id: req.userId }).forUpdate().select('id', 'coin', 'balance', 'default_currency').first();
            if (!user) {
                const err = new Error('User not found.');
                err.status = 400;
                throw err;
            }

            const currentCoin = Number(user.coin || 0);
            if (currentCoin < coinsNeeded) {
                const err = new Error('Not enough coins.');
                err.status = 400;
                throw err;
            }

            const oldBalance = Number(user.balance || 0);
            const newBalance = Number((oldBalance + creditInr).toFixed(2));
            const newCoin = currentCoin - coinsNeeded;

            await trx('users').where({ id: user.id }).update({
                coin: newCoin,
                balance: newBalance,
            });

            await trx('balancelogs').insert({
                user_id: user.id,
                user_old_balance: oldBalance,
                user_new_balance: newBalance,
                amount: creditInr,
                message: `Coin redeem (${coinsNeeded} coins)`,
                currency: user.default_currency || 'INR',
                type: 'coin_redeem',
                gst: 0,
            });

            return {
                coin: newCoin,
                redeemed_coin: coinsNeeded,
                balance: newBalance,
                amount: creditInr,
            };
        });

        const user = await db('users').where({ id: req.userId }).select('default_currency').first();
        const currency = user?.default_currency || 'INR';
        const currencyData = await db('currency').select('user_inr_rate').where({ currency_name: currency }).first();
        const symbol = getCurrencySymbolByCurrency(currency);

        return res.status(200).json({
            success: true,
            data: {
                coin: result.coin,
                redeemed_coin: result.redeemed_coin,
                amount: convertCurrency(result.amount, currencyData?.user_inr_rate || 1, currency),
                balance: convertCurrency(result.balance, currencyData?.user_inr_rate || 1, currency),
                currency: symbol,
            },
            message: 'Coins redeemed successfully',
        });
    } catch (err) {
        console.error(err);
        if (err.status === 400) {
            return res.status(400).json({ success: false, message: err.message });
        }
        res.status(500).json({ success: false, message: 'Server error' });
    }
}

async function getRecommendations(req, res) {
    try {
        let page = parseInt(req.query.page) || 1;
        let limit = parseInt(req.query.limit) || 20;
        const { category_id, title, category } = req.query;

        if (page < 1) page = 1;
        if (limit < 1) limit = 20;
        const offset = (page - 1) * limit;

        const filter = { user_id: req.userId };
        const userRow = await db('users').where({ id: req.userId }).select('default_currency').first();
        const currencyCode = userRow?.default_currency || 'INR';

        // Filter by category if provided


        let query = db('recommendations as b')
            .where(filter);

        let countQuery = db('recommendations as b')
            .leftJoin('pandits as c', 'c.id', 'b.pandit_id')
            .where(filter);

        // Filter by title if provided


        const blogs = await query
            .leftJoin('pandits as c', 'c.id', 'b.pandit_id')
            .select('b.id', 'b.title', 'b.main_price', 'b.price', 'b.created_at', 'b.review', 'b.url', 'c.display_name as name', 'c.profile', 'b.pandit_id')
            .orderBy('b.id', 'desc')
            .limit(limit)
            .offset(offset);

        const [{ count }] = await countQuery.count('* as count');

        const total = parseInt(count);
        const totalPages = Math.ceil(total / limit);
        const results = (blogs || []).map((b) => ({
            ...b,
            main_price: roundMoney(b.main_price, currencyCode),
            price: roundMoney(b.price, currencyCode),
        }));
        const response = {
            page,
            limit,
            total,
            totalPages,
            results
        };

        return res.status(200).json({
            success: true,
            data: response,
            message: 'recommendation list fetched successfully'
        });
    } catch (err) {
        console.error(err);
        res.status(500).json({ success: false, message: 'Server error' });
    }
}

function todayInIndia() {
    return new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Kolkata' }).format(new Date());
}

async function upsertUserLogin(userId) {
    const now = new Date();
    const loginDate = todayInIndia();
    await db('userlogins')
        .insert({
            user_id: Number(userId),
            login_at: now,
            login_date: loginDate,
            created_at: now,
        })
        .onConflict(['user_id', 'login_date'])
        .merge({
            login_at: now,
        });
}

async function findIsFree(req, res) {
    try {
        const existing = await db('users').where({ id: req.userId }).select('offer_amount', 'default_currency').first();
        const response = { is_free: false, is_offer: false, offer_detail: {} }

        if (existing?.offer_amount == 0) {
            const order = await db('orders').where({ user_id: Number(req.userId) }).whereNotIn('status', ['cancel', 'rejected']).select('id').first();
            const payment = await db('payments').where({ user_id: Number(req.userId) }).whereIn('status', ['pending', 'success']).select('id').first();
            if (!order && !payment) {
                const setting = await db('settings').select('currency_amount').first();
                const currencyItem = JSON.parse(setting?.currency_amount || '[]').find(
                    item => item?.currency === (existing?.default_currency || 'INR')
                );
                if (currencyItem) {
                    const offerCurrency = currencyItem?.currency || existing?.default_currency || 'INR';
                    currencyItem.currency = getCurrencySymbolByCurrency(offerCurrency)
                    currencyItem.amount = roundMoney(currencyItem.amount, offerCurrency)
                    currencyItem.offer_amount = roundMoney(currencyItem.offer_amount, offerCurrency)
                    response.is_offer = true
                    response.offer_detail = currencyItem
                }
            }
        }
        await upsertUserLogin(req.userId);
        return res.status(200).json({ success: true, data: response, message: 'Get successfully' });
    }
    catch (err) {
        console.error(err);
        res.status(500).json({ success: false, message: 'Server error' });
    }
}

/** Logged-in user dashboard counts / summary */
async function getUserStats(req, res) {
    try {
        const userId = req.userId;


        const [{ count }] = await db('payments')
            .where({
                user_id: Number(userId),
                status: 'success',
            })
            .whereNull('deleted_at')
            .count('* as count');

        // const [
        //     rechargeAgg,
        //     favouriteAgg,
        //     orderAgg,
        //     lastConsultation,
        //     remedyCountRow,
        //     remedies,
        //     giftCountRow,
        // ] = await Promise.all([
        //     rechargeBase
        //         .clone()
        //         .select(
        //             db.raw('COUNT(*)::int as recharge_count'),
        //             db.raw('COALESCE(SUM(amount), 0) as total_recharge_amount'),
        //             db.raw('MAX(COALESCE(updated_at, created_at)) as last_recharge_date'),
        //         )
        //         .first(),
        //     db('follows')
        //         .where({ user_id: userId, type: 'user' })
        //         .count('* as count')
        //         .first(),
        //     db('orders')
        //         .where({ user_id: userId })
        //         .whereNull('deleted_at')
        //         .whereNot('status', 'cancel')
        //         .count('* as count')
        //         .first(),
        //     db('orders')
        //         .where({ user_id: userId, status: 'completed' })
        //         .whereNull('deleted_at')
        //         .select(db.raw('MAX(COALESCE(end_time, updated_at, created_at)) as last_consultation_date'))
        //         .first(),
        //     db('recommendations')
        //         .where({ user_id: userId })
        //         .count('* as count')
        //         .first(),
        //     db('recommendations as b')
        //         .leftJoin('pandits as c', 'c.id', 'b.pandit_id')
        //         .where({ 'b.user_id': userId })
        //         .select(
        //             'b.id',
        //             'b.title',
        //             'b.main_price',
        //             'b.price',
        //             'b.created_at',
        //             'b.review',
        //             'b.url',
        //             'b.pandit_id',
        //             'c.display_name as name',
        //             'c.profile',
        //         )
        //         .orderBy('b.id', 'desc'),
        //     db('balancelogs')
        //         .where({ user_id: userId })
        //         .whereNull('deleted_at')
        //         .where('message', 'like', 'Send gift%')
        //         .count('* as count')
        //         .first(),
        // ]);

        // const data = {
        //     recharge_count: Number(rechargeAgg?.recharge_count || 0),
        //     total_recharge_amount: Number(rechargeAgg?.total_recharge_amount || 0),
        //     last_recharge_date: rechargeAgg?.last_recharge_date || null,
        //     total_favourite_astrologers: Number(favouriteAgg?.count || 0),
        //     last_consultation_date: lastConsultation?.last_consultation_date || null,
        //     total_order_count: Number(orderAgg?.count || 0),
        //     recommend_remedy_count: Number(remedyCountRow?.count || 0),
        //     recommend_remedy: remedies || [],
        //     send_gift_count: Number(giftCountRow?.count || 0),
        // };

        const data = {
            recharge_count: Number(count),
            total_recharge_amount: 0,
            last_recharge_date: '2026-06-10',
            total_favourite_astrologers: 0,
            last_consultation_date: '2026-06-09',
            total_order_count: 0,
            recommend_remedy_count: 0,
            recommend_remedy: "",
            send_gift_count: 0,
        };

        return res.status(200).json({
            success: true,
            data,
            message: 'User stats fetched successfully',
        });
    } catch (err) {
        console.error(err);
        res.status(500).json({ success: false, message: 'Server error' });
    }
}

async function getCurrencyList(req, res) {
    try {
        const authHeader = req.headers.authorization;
        const tokenData = decodeJWT(authHeader);
        const result = tokenData?.currency !== 'INR'
            ? await db('currency').select('*').where({ status: "active" }).whereNull('deleted_at')
            : [];

        result?.map(item => {
            item.icon = getCurrencyIconByCurrency(item?.currency_name)
        })

        return res.status(200).json({
            success: true,
            data: result,
            message: 'Currency successful',
        });
    }
    catch (err) {
        console.error(err);
        res.status(500).json({ success: false, message: 'Server error' });
    }
}

async function updateCurrency(req, res) {
    try {
        const { currency } = req.body
        const user = await db('users')
            .where('id', Number(req?.userId))
            .first();
        if (!user) return res.status(400).json({ success: false, message: 'Please enter correct user.' });

        if (user?.offer_amount != 0) {
            return res.status(400).json({ success: false, message: 'Please Complete 1 order.' });
        }
        const currencyData = await db('currency').where({ currency_name: currency }).whereNull('deleted_at').first();
        if (!currencyData) return res.status(400).json({ success: false, message: 'Please enter correct currency.' });

        await db('users').where({ id: Number(req?.userId) }).update({ default_currency: currency })

        return res.status(200).json({
            success: true,
            data: null,
            message: 'User currency successfully',
        });
    }
    catch (err) {
        console.error(err);
        res.status(500).json({ success: false, message: 'Server error' });
    }
}

async function getGiftList(req, res) {
    try {
        const userDetail = await db('users').where({ id: Number(req.userId) }).select('default_currency').first();
        const currency = userDetail?.default_currency || 'INR'
        let result = await db('gifts')
            .whereRaw("(amount::jsonb)->>? IS NOT NULL", [currency])
            .whereNull('deleted_at')
            .orderBy('id', 'asc')
        if (result?.length > 0) {
            const symbol = getCurrencySymbolByCurrency(currency);
            const rate = await db('currency').where({ currency_name: currency }).select('user_inr_rate').first();
            result.map(item => {
                const amount = JSON.parse(item?.amount);
                item.amount = roundMoney(amount[currency] || 0, currency)
                item.currency = symbol
                item.inr_amount = roundMoney((Number(amount[currency] || 0) * Number(rate?.user_inr_rate || 1)), 'INR')
            })
        }
        return res.status(200).json({
            success: true,
            data: result,
            message: 'gift successful',
        });
    }
    catch (err) {
        console.error(err);
        res.status(500).json({ success: false, message: 'Server error' });
    }
}

async function getInboxMessages(req, res) {
    try {
        let page = parseInt(req.query.page) || 1;
        let limit = parseInt(req.query.limit) || 20;
        if (page < 1) page = 1;
        if (limit < 1) limit = 20;

        const offset = (page - 1) * limit;
        const userId = Number(req.userId);

        const countRow = await db('inbox_messages')
            .where({ user_id: userId })
            .countDistinct('pandit_id as count')
            .first();

        const results = await db('inbox_messages as im')
            .leftJoin('pandits as p', 'p.id', 'im.pandit_id')
            .select(
                'im.pandit_id',
                'p.display_name as pandit_name',
                'p.profile as pandit_profile',
                'p.online as pandit_online',
                db.raw('MAX(im.id) as id'),
                db.raw('(ARRAY_AGG(im.message ORDER BY im.created_at DESC))[1] as message'),
                db.raw('BOOL_OR(im.is_read = false) as has_unread'),
                db.raw('COUNT(im.id)::int as message_count'),
                db.raw('COUNT(im.id) FILTER (WHERE im.is_read = false)::int as unread_count'),
                db.raw('MAX(im.created_at) as created_at'),
                db.raw('MAX(im.updated_at) as updated_at')
            )
            .where('im.user_id', userId)
            .groupBy('im.pandit_id', 'p.display_name', 'p.profile', 'p.online')
            .orderByRaw('MAX(im.created_at) DESC')
            .limit(limit)
            .offset(offset);

        const total = parseInt(countRow?.count) || 0;
        return res.status(200).json({
            success: true,
            data: {
                page,
                limit,
                total,
                totalPages: Math.ceil(total / limit),
                results,
            },
            message: 'Inbox messages fetched successfully',
        });
    } catch (err) {
        console.error(err);
        res.status(500).json({ success: false, message: 'Server error' });
    }
}

async function getInboxDetail(req, res) {
    try {
        const panditId = Number(req.query.pandit_id);
        if (!panditId) {
            return res.status(400).json({ success: false, message: 'pandit_id is required.' });
        }

        let page = parseInt(req.query.page) || 1;
        let limit = parseInt(req.query.limit) || 20;
        if (page < 1) page = 1;
        if (limit < 1) limit = 20;

        const offset = (page - 1) * limit;
        const userId = Number(req.userId);

        const pandit = await db('pandits')
            .select('id', 'display_name as name', 'profile', 'online')
            .where({ id: panditId })
            .whereNull('deleted_at')
            .first();

        if (!pandit) {
            return res.status(404).json({ success: false, message: 'Pandit not found.' });
        }

        const [{ count }] = await db('inbox_messages')
            .count('* as count')
            .where({ user_id: userId, pandit_id: panditId });

        const results = await db('inbox_messages')
            .select(
                'id',
                'user_id',
                'pandit_id',
                'message',
                'is_read',
                'type',
                'created_at',
                'updated_at'
            )
            .where({ user_id: userId, pandit_id: panditId })
            .orderBy('created_at', 'desc')
            .limit(limit)
            .offset(offset);

        // mark unread as read when opening chat
        await db('inbox_messages')
            .where({ user_id: userId, pandit_id: panditId, is_read: false })
            .update({ is_read: true, updated_at: new Date() });

        const total = parseInt(count) || 0;
        return res.status(200).json({
            success: true,
            data: {
                pandit,
                page,
                limit,
                total,
                totalPages: Math.ceil(total / limit),
                results,
            },
            message: 'Inbox detail fetched successfully',
        });
    } catch (err) {
        console.error(err);
        res.status(500).json({ success: false, message: 'Server error' });
    }
}

async function getReferalCode(req, res) {
    try {
        const user = await db('users')
            .select('id', 'referal_code', 'default_currency')
            .where({ id: req.userId })
            .first();
        if (!user) return res.status(400).json({ success: false, message: 'Please enter correct user.' });

        let referal_code = String(user.referal_code || '').trim();
        if (!referal_code) {
            referal_code = await createUniqueReferralCode();
            await db('users').where({ id: user.id }).update({ referal_code });
        }

        const win = await db('referral_bonuses')
            .where({ currency: user.default_currency })
            .first();

        const response = { referal_code }
        if (win) {
            const currencyData = await db('currency').select('currency_name', 'user_inr_rate').where({ currency_name: user.default_currency || 'INR' }).first();
            if (currencyData) {
                response.amount = convertCurrency(win.amount, (currencyData?.user_inr_rate || 1), user.default_currency || 'INR');
                response.symbol = getCurrencySymbolByCurrency(user.default_currency)
            }
        }
        return res.status(200).json({
            success: true,
            data: response,
            message: 'Referal code fetched successfully',
        });
    } catch (err) {
        console.error(err);
        res.status(500).json({ success: false, message: 'Server error' });
    }
}

async function updatePackages(req, res) {
    try {
        const { packages } = req.body;
        if (!packages) return res.status(400).json({ success: false, message: 'packages is required.' });

        const user = await db('users')
            .where({ id: req.userId })
            .first();
        if (!user) return res.status(400).json({ success: false, message: 'Please enter correct user.' });

        await db('users').where({ id: user.id }).update({ packages });

        return res.status(200).json({ success: true, data: null, message: 'Packages updated successfully' });
    } catch (err) {
        console.error(err);
        res.status(500).json({ success: false, message: 'Server error' });
    }
}

module.exports = { updateProfile, getProfile, getBalance, updateToken, updateAllowNotification, getAllowNotification, profileUpdate, makeAvtarString, deleteMyAccount, getRecharge, getRechargeBanner, getCookie, addUserCoin, scratchCard, getAstroCoinTasks, getUserCoins, getCoinRedeems, redeemCoin, getRecommendations, findIsFree, getUserStats, getCurrencyList, updateCurrency, getGiftList, getInboxMessages, getInboxDetail, getReferalCode, updatePackages };
