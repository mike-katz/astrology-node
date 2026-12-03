const db = require('../db');
const { decrypt, encrypt } = require('../utils/crypto');
const { decodeJWT, deepParse, convertCurrency } = require('../utils/decodeJWT');
require('dotenv').config();
const jwt = require('jsonwebtoken');
const { isValidMobile } = require('../utils/decodeJWT');
const axios = require('axios');
const sendMail = require('../utils/sendMail');
const { getCache } = require("../config/redisClient");
const { uploadImageToAzure, deleteFileFromAzure } = require('../utils/azureUploader');
const { sendSMS, verifySMS } = require('./authController');
const { getClientIp } = require('../utils/getClientIp');
const { getCurrencyByCountry, getCurrencySymbolByCurrency } = require('../utils/countryCurrencyMap');
const { applyRateMultiplier } = require('../utils/rateMultiplier');
const { getDisplayPanditRate } = require('../utils/userPanditRate');
const geoip = require('geoip-lite');

const PANDIT_LIST_MAX = 150;
const PANDIT_FIRST_WINDOW = 20;
const PANDIT_BUSY_IN_FIRST = 5;
const PANDIT_PERF_BUNCHES = [
    { min: 90, max: 100, limit: 25 }, // 100-90
    { min: 80, max: 90, limit: 25 },  // 90-80
    { min: 70, max: 80, limit: 25 },  // 80-70
];
const DUPLICATE_MOBILE_MSG = 'Your mobile number already registered.';

function shuffleArray(list) {
    const arr = [...list];
    for (let i = arr.length - 1; i > 0; i--) {
        const j = Math.floor(Math.random() * (i + 1));
        [arr[i], arr[j]] = [arr[j], arr[i]];
    }
    return arr;
}

function findActivePanditByMobile(mobile) {
    return db('pandits')
        .where({ mobile: String(mobile || '').trim() })
        .first();
}

function findActiveOnboardingByMobile(mobile, country_code) {
    return db('onboardings')
        .where({
            mobile: String(mobile || '').trim(),
            country_code: String(country_code || '').trim(),
        })
        .orderBy('id', 'asc')
        .first();
}

const PANDIT_LIST_SELECT = [
    'p.display_name as name',
    'p.id',
    'p.languages',
    'p.experience',
    'p.profile',
    'p.available_for',
    'p.total_chat_minutes',
    'p.total_call_minutes',
    'p.primary_expertise',
    'p.secondary_expertise',
    'p.discounted_chat_call_rate',
    'p.final_chat_call_rate',
    'p.waiting_time',
    'p.unlimited_free_calls_chats',
    'p.chat',
    'p.call',
    'p.online',
    'p.rating_1',
    'p.rating_2',
    'p.rating_3',
    'p.rating_5',
    'p.rating_4',
    'p.total_orders',
    'p.tag',
    'p.chat_call_rate',
    'p.all_performance',
];

const RATING_RATIO_RAW = `
    CASE 
        WHEN (COALESCE(p.rating_1, 0) + COALESCE(p.rating_2, 0) + COALESCE(p.rating_3, 0) + COALESCE(p.rating_4, 0) + COALESCE(p.rating_5, 0)) > 0 
        THEN (COALESCE(p.rating_5, 0) + COALESCE(p.rating_4, 0))::float / 
             (COALESCE(p.rating_1, 0) + COALESCE(p.rating_2, 0) + COALESCE(p.rating_3, 0) + COALESCE(p.rating_4, 0) + COALESCE(p.rating_5, 0))::float
        ELSE 0 
    END
`;

function applyChatCallFilter(query, { type, isFree, search }) {
    if (search?.trim()) return query;
    if (isFree || !type) {
        return query.andWhere(function () {
            this.where('p.chat', true).orWhere('p.call', true);
        });
    }
    return query.andWhere(function () {
        if (type === 'call') this.where('p.call', true);
        if (type === 'chat') this.where('p.chat', true);
    });
}

function applyPanditFilters(query, { search, secondary_expertise, skill, language, gender, top_astrologers, country }) {
    if (search?.trim()) {
        query.andWhere('p.display_name', 'ilike', `%${search.trim()}%`);
    }

    if (secondary_expertise && secondary_expertise != 'all') {
        query.andWhere('p.secondary_expertise', 'ILIKE', `%${secondary_expertise.trim()}%`);
    }

    if (Array.isArray(skill) && skill.length) {
        const skills = skill.map(s => s?.trim()).filter(Boolean).map(s => `%${s}%`);
        query.andWhereRaw(
            `p.primary_expertise ILIKE ANY (ARRAY[${skills.map(() => '?').join(',')}])`,
            skills
        );
    }

    if (Array.isArray(language) && language.length) {
        const languages = language.map(s => s?.trim()).filter(Boolean).map(s => `%${s}%`);
        query.andWhereRaw(
            `p.languages ILIKE ANY (ARRAY[${languages.map(() => '?').join(',')}])`,
            languages
        );
    }

    if (Array.isArray(gender) && gender.length) {
        const genders = gender.map(g => g?.trim().toLowerCase()).filter(Boolean);
        query.whereIn(db.raw('LOWER(p.gender)'), genders);
    }

    if (Array.isArray(top_astrologers) && top_astrologers.length && !top_astrologers.includes('All')) {
        const tags = top_astrologers.map(g => g?.trim().toLowerCase()).filter(Boolean);
        query.whereIn(db.raw('LOWER(p.tag)'), tags);
    }

    if (Array.isArray(country) && country.length == 1) {
        if (country[0] == 'India') {
            query.andWhere('p.country', 'India');
        } else {
            query.andWhereNot('p.country', 'India');
        }
    }

    return query;
}

function applyPanditSort(query, { sort_by, sorting }) {
    if (sort_by == 'rating_high_to_low') {
        query.orderByRaw(RATING_RATIO_RAW + ' DESC').orderBy('p.total_orders', 'desc');
    } else if (sort_by == 'rating_low_to_high') {
        query.orderByRaw(RATING_RATIO_RAW + ' ASC').orderBy('p.total_orders', 'desc');
    } else if (sorting?.length > 0) {
        query.orderBy(sorting);
    }
    query.orderByRaw('RANDOM()');
    return query;
}

function getFirstImage(image) {
    if (!image) return null;
    const parsed = deepParse(image);
    if (Array.isArray(parsed) && parsed.length > 0) return parsed[0];
    if (typeof parsed === 'string' && parsed.trim()) return parsed.trim();
    return null;
}

function excludePanditIds(query, excludeIds) {
    if (excludeIds.length > 0) {
        query.whereNotIn('p.id', excludeIds);
    }
    return query;
}

function formatPanditResults(user, currency, currencyData, rateMultiplier = 1) {
    const symbol = getCurrencySymbolByCurrency(currency);
    const panditInrRate = currencyData?.pandit_inr_rate || 1;
    return user.map(item => {
        item.currency = symbol;
        item.chat_call_rate = getDisplayPanditRate(item.chat_call_rate, rateMultiplier, panditInrRate, currency);
        item.discounted_chat_call_rate = getDisplayPanditRate(item.discounted_chat_call_rate, rateMultiplier, panditInrRate, currency);
        item.final_chat_call_rate = getDisplayPanditRate(item.final_chat_call_rate, rateMultiplier, panditInrRate, currency);
        item.govt_id = item?.govt_id ? deepParse(item?.govt_id) : [];
        item.available_for = item?.available_for ? deepParse(item?.available_for) : [];
        item.languages = item?.languages ? deepParse(item?.languages) : [];
        item.primary_expertise = item?.primary_expertise ? deepParse(item?.primary_expertise) : [];
        item.secondary_expertise = item?.secondary_expertise ? deepParse(item?.secondary_expertise) : [];
        item.certificate = item?.certificate ? deepParse(item?.certificate) : [];
        if (item?.unlimited_free_calls_chats) {
            item.chat = true;
        }
        item.online = item.chat || item.call ? true : false
        return item;
    });
}

async function getPandits(req, res) {
    try {
        const ip = getClientIp(req);
        let currency = "INR";
        if (ip) {
            const geo = geoip.lookup(ip);
            const country = geo ? geo.country : 'IN';
            currency = getCurrencyByCountry(country);
            currency = currency?.currency
        }
        console.log("req.query", req.query);
        const reqPage = parseInt(req.query.page) || 1;
        if (reqPage != 1) {
            const response = {
                page: reqPage,
                limit: PANDIT_LIST_MAX,
                total: 0,
                totalPages: 1,
                results: []
            }
            return res.status(200).json({ success: true, data: response, message: 'List success' });
        }
        let page = 1;
        let limit = PANDIT_LIST_MAX;
        if (page < 1) page = 1;
        const offset = (page - 1) * limit;
        let { type, search, sort_by, skill, language, gender, country, offer, top_astrologers, secondary_expertise } = req.query
        const filter = {
            "p.status": "active",
            "p.deleted_at": null
        }
        const authHeader = req.headers.authorization;
        let isFree = false
        let rateMultiplier = 1
        if (authHeader) {
            const token = authHeader?.split(' ')[1];
            if (token) {
                console.log("token", token);
                const tokenData = decodeJWT(authHeader)
                if (tokenData?.success || tokenData?.data?.userId) {
                    const redisKey = `${process.env.REDIS_USER_KEY}${tokenData?.data?.userId}`;
                    const redisToken = await getCache(redisKey);
                    if (redisToken == token) {
                        const userId = tokenData?.data?.userId
                        console.log("inside token");
                        const [{ count }] = await db('orders')
                            .count('* as count')
                            .where({ user_id: Number(userId) })
                            .whereIn('status', ['continue', 'completed', 'pending']);
                        isFree = count == 0 ? true : false;
                        const userData = await db('users').select('language', 'default_currency', 'rate_multiplier', 'rate_multiplier_enabled').where({ id: Number(userId) }).first();
                        console.log("userData", userData?.default_currency);
                        if (userData?.default_currency) {
                            currency = userData.default_currency
                        }
                        rateMultiplier = userData;
                        if (isFree) {
                            language = userData?.language ? deepParse(userData?.language) : [] || []
                        }
                    }
                }
            }
        }
        let sort
        let orderBy
        let sorting = []
        const currencyData = await db('currency').select('currency_name', 'pandit_inr_rate').where({ currency_name: currency || 'INR' }).first();

        if (sort_by) {
            if (sort_by == 'popularity') {
                sort = 'tag'
                orderBy = 'desc'
            }
            if (sort_by == 'experience_high_to_low') {
                sort = 'experience'
                orderBy = 'desc'
            }

            if (sort_by == 'experience_low_to_high') {
                sort = 'experience'
                orderBy = 'asc'
            }
            if (sort_by == 'orders_low_to_high') {
                sort = 'total_orders'
                orderBy = 'asc'
            }
            if (sort_by == 'orders_high_to_low') {
                sort = 'total_orders'
                orderBy = 'desc'
            }
            if (sort_by == 'price_low_to_high') {
                sort = 'final_chat_call_rate'
                orderBy = 'asc'
            }
            if (sort_by == 'price_high_to_low') {
                sort = 'final_chat_call_rate'
                orderBy = 'desc'
            }

            sorting.push({
                column: sort, order: orderBy
            })
            if (sort_by == 'rating_high_to_low') {
                // Clear the previous sorting and use rating ratio instead
                sorting = []
            }
            if (sort_by == 'rating_low_to_high') {
                // Clear the previous sorting and use rating ratio instead
                sorting = []
            }
        }

        if (Array.isArray(sorting)) {
            // Filter out entries where column or order is undefined/null
            sorting = sorting.filter(item => {
                return item && item.column !== undefined && item.order !== undefined && item.column !== null && item.order !== null;
            });
        }
        console.log("isFree", isFree);

        const filterParams = { type, isFree, search, secondary_expertise, skill, language, gender, top_astrologers, country };
        let user = [];
        const excludeIds = [];

        const basePanditQuery = () => {
            let q = db('pandits as p').select(PANDIT_LIST_SELECT).where(filter);
            q = applyChatCallFilter(q, filterParams);
            q = applyPanditFilters(q, filterParams);
            return q;
        };

        // Explicit sort_by / search: keep filtered sorted list (no busy/performance mix)
        if (sort_by || search?.trim()) {
            let sortedQuery = basePanditQuery();
            sortedQuery = applyPanditSort(sortedQuery, { sort_by, sorting });
            user = await sortedQuery.limit(PANDIT_LIST_MAX).offset(offset);
        } else {
            // 1) Busy (waiting_time / continue order) — max 5 random
            let busyQuery = basePanditQuery()
                .where(function () {
                    this.whereNotNull('p.waiting_time')
                        .orWhereExists(function () {
                            this.select(db.raw('1'))
                                .from('orders as o')
                                .whereRaw('o.pandit_id = p.id')
                                .andWhere('o.status', 'continue');
                        });
                })
                .orderByRaw('RANDOM()')
                .limit(PANDIT_BUSY_IN_FIRST);
            const busyResults = await busyQuery;
            busyResults.forEach((item) => excludeIds.push(item.id));

            // 2) Performance bunches (all_performance): 100-90, 90-80, 80-70 — 25 each, random
            const performanceResults = [];
            for (const bunch of PANDIT_PERF_BUNCHES) {
                let perfQuery = basePanditQuery()
                    .whereNotNull('p.all_performance')
                    .andWhere('p.all_performance', '>=', bunch.min);
                if (bunch.max >= 100) {
                    perfQuery.andWhere('p.all_performance', '<=', bunch.max);
                } else {
                    perfQuery.andWhere('p.all_performance', '<', bunch.max);
                }
                perfQuery = excludePanditIds(perfQuery, excludeIds);
                perfQuery.orderByRaw('RANDOM()');
                const bunchRows = await perfQuery.limit(bunch.limit);
                performanceResults.push(...bunchRows);
                bunchRows.forEach((item) => excludeIds.push(item.id));
            }

            // 3) Other random — fill remaining to 100
            const otherNeed = PANDIT_LIST_MAX - busyResults.length - performanceResults.length;
            let otherResults = [];
            if (otherNeed > 0) {
                let otherQuery = basePanditQuery();
                otherQuery = excludePanditIds(otherQuery, excludeIds);
                otherQuery.orderByRaw('RANDOM()');
                otherResults = await otherQuery.limit(otherNeed);
                otherResults.forEach((item) => excludeIds.push(item.id));
            }

            // First 20: ~5 busy at random spots + performance + other, then shuffle window
            const firstPool = [...busyResults];
            const nonBusyPool = [...performanceResults, ...otherResults];
            while (firstPool.length < PANDIT_FIRST_WINDOW && nonBusyPool.length > 0) {
                firstPool.push(nonBusyPool.shift());
            }
            const first20 = shuffleArray(firstPool).slice(0, PANDIT_FIRST_WINDOW);
            const firstIds = new Set(first20.map((p) => p.id));
            const rest = nonBusyPool.filter((p) => !firstIds.has(p.id));
            user = [...first20, ...rest].slice(0, PANDIT_LIST_MAX);
        }

        user = user.slice(0, PANDIT_LIST_MAX);
        const total = user.length;
        const totalPages = 1;

        console.log("currency", currency);
        user = formatPanditResults(user, currency, currencyData, rateMultiplier);
        const response = {
            page,
            limit,
            total,
            totalPages: 1,
            results: user
        }
        return res.status(200).json({ success: true, data: response, message: 'List success' });
    }
    catch (err) {
        console.error(err);
        res.status(500).json({ success: false, message: 'Server error' });
    }
}

async function getPanditDetail(req, res) {
    const { id, display_name } = req.query;
    let user;
    if (display_name) {
        const trimmedDisplayName = typeof display_name === 'string' ? display_name.trim() : '';
        user = await db('pandits').whereRaw('TRIM(display_name) = ?', [trimmedDisplayName]).first();
    } else if (id) {
        user = await db('pandits').where({ id }).first();
    } else {
        return res.status(400).json({ success: false, message: 'Provide id or display_name.' });
    }
    if (!user) return res.status(400).json({ success: false, message: 'pandit not available.' });
    // const review = await db('reviews as r')
    //     .where('r.pandit_id', id)
    //     .orderBy('r.created_at', 'desc')
    //     .limit(3);

    const panditId = Number(user.id);
    const now = new Date();
    const [gallery, isLive, remedyRows] = await Promise.all([
        db('panditgallery').where({ pandit_id: user?.id }).orderBy('order', 'asc'),
        db('live_streams').where({ pandit_id: user?.id, status: "live" }).first(),
        db('astroremedypoojas')
            .select('id', 'remedy_id', 'name', 'amount', 'discount', 'image', 'total_orders', 'pooja_type', 'pooja_time')
            .where({ status: true })
            .whereNull('deleted_at')
            .andWhere(function () {
                this.whereRaw('pandit_id::text = ?', [String(panditId)])
                    .orWhereRaw('pandit_id::jsonb @> to_jsonb(?::int)', [panditId])
                    .orWhereRaw('pandit_id::jsonb @> jsonb_build_array(?::int)', [panditId]);
            })
            .orderBy('id', 'desc'),
    ]);

    const ip = getClientIp(req);
    let currency = "INR";
    if (ip) {
        const geo = geoip.lookup(ip);
        const country = geo ? geo.country : 'IN';
        currency = getCurrencyByCountry(country);
        currency = currency?.currency
    }

    const response = {
        id: user?.id,
        name: user?.display_name,
        languages: user?.languages ? deepParse(user?.languages) : [],
        primary_expertise: user?.primary_expertise ? deepParse(user?.primary_expertise) : [],
        experience: user?.experience,
        profile: user?.profile,
        waiting_time: user?.waiting_time,

        chat_call_rate: user?.chat_call_rate,
        available_for: user?.available_for ? deepParse(user?.available_for) : [],
        discounted_chat_call_rate: user?.discounted_chat_call_rate,
        final_chat_call_rate: user?.final_chat_call_rate,
        unlimited_free_calls_chats: user?.unlimited_free_calls_chats,
        chat: user?.chat,
        call: user?.call,
        about: user?.about,
        chat: user?.chat,
        call: user?.call,
        total_chat_minutes: user?.total_chat_minutes,
        total_call_minutes: user?.total_call_minutes,
        rating_1: user?.rating_1,
        rating_2: user?.rating_2,
        rating_3: user?.rating_3,
        rating_4: user?.rating_4,
        rating_5: user?.rating_5,
        total_orders: user?.total_orders,
        tag: user?.tag,
        audio_intro: user?.audio_intro,
        video_intro: user?.video_intro,
        // reviews: review,
        isFollow: false,
        gallery,
        currency,
        is_live: isLive ? true : false
    }
    if (user?.unlimited_free_calls_chats) {
        user.chat = true
    }
    user.online = user?.chat || user?.call ? true : false;
    let rateMultiplier = 1;
    const authHeader = req.headers.authorization;
    // console.log("authHeader", authHeader);
    if (authHeader && authHeader.startsWith('Bearer ')) {
        const token = authHeader.split(' ')[1];
        const decryptToken = decrypt(token);
        const verified = jwt.verify(decryptToken, process.env.JWT_SECRET);
        // console.log("verified", verified);
        if (verified?.userId) {
            const follow = await db('follows').where({ 'pandit_id': user?.id, 'user_id': verified?.userId }).first();
            const userDetail = await db('users').where({ 'id': Number(verified?.userId) }).select('default_currency', 'rate_multiplier', 'rate_multiplier_enabled').first();
            if (userDetail?.default_currency) {
                currency = userDetail.default_currency
            }
            rateMultiplier = userDetail;
            // console.log("user", user);
            if (follow) {
                response.isFollow = true
            }
        }
    }

    const currencyData = await db('currency').select('currency_name', 'pandit_inr_rate').where({ currency_name: currency || 'INR' }).first();
    if (currencyData) {
        response.chat_call_rate = getDisplayPanditRate(user.chat_call_rate, rateMultiplier, currencyData?.pandit_inr_rate || 1, currency);
        response.discounted_chat_call_rate = getDisplayPanditRate(user.discounted_chat_call_rate, rateMultiplier, currencyData?.pandit_inr_rate || 1, currency);
        response.final_chat_call_rate = getDisplayPanditRate(user.final_chat_call_rate, rateMultiplier, currencyData?.pandit_inr_rate || 1, currency);
    }
    const rate = currencyData?.pandit_inr_rate || 1;
    const symbol = getCurrencySymbolByCurrency(currency)
    response.currency = symbol;
    response.remedies = (remedyRows || []).map((item) => ({
        id: item.id,
        remedy_id: item.remedy_id,
        name: item.name,
        amount: convertCurrency(applyRateMultiplier(item.amount, rateMultiplier), rate, currency),
        discount: convertCurrency(applyRateMultiplier(item.discount || 0, rateMultiplier), rate, currency),
        currency: symbol,
        total_orders: Number(item.total_orders || 0),
        pooja_type: item.pooja_type,
        pooja_time: item.pooja_time,
        image: getFirstImage(item.image),
    }));
    return res.status(200).json({ success: true, data: response, message: 'Detail success' });
}

async function signup(req, res) {
    try {
        const { mobile, country_code } = req.body;
        if (!mobile || !country_code) return res.status(400).json({ success: false, message: 'Mobile number required.' });
        const isValid = isValidMobile(mobile);
        if (!isValid) return res.status(400).json({ success: false, message: 'Enter valid mobile number.' });
        const pandit = await findActivePanditByMobile(mobile);
        if (pandit) return res.status(400).json({ success: false, message: DUPLICATE_MOBILE_MSG });

        const user = await db('otpmanages').where(function () {
            this.where('mobile', mobile);
        }).first();

        const onboardings = await findActiveOnboardingByMobile(mobile, country_code);
        if (onboardings && onboardings?.status == 'blocked') {
            return res.status(400).json({ success: false, message: 'Your account is blocked.' });
        }

        const setting = await db('settings').select('otp_provider').first();
        if (country_code != '+91') {
            const response = await sendSMS(mobile, country_code)
            if (!response.return) return res.status(400).json({ success: false, message: response?.message });
        }
        else if (setting?.otp_provider == 'bulksms') {
            const response = await sendSMS(mobile, country_code)
            if (!response.return) return res.status(400).json({ success: false, message: response?.message });
        } else {
            const url = `http://pro.trinityservices.co.in/generateOtp.jsp?userid=${process.env.OTP_USERNAME}&key=${process.env.OTP_KEY}&mobileno=${mobile}&timetoalive=600&sms=%7Botp%7D%20is%20the%20one%20time%20password%20for%20Astroguruji%20Application.%20AstrotalkGuruji`
            let otpResponse;
            try {
                otpResponse = await axios.get(url);
                otpResponse = otpResponse.data
            } catch (error) {
                console.error('Acquire API failed:', error.message);
                otpResponse = null;
            }
            if (!user) {
                await db('otpmanages').insert({ mobile, country_code, otp: otpResponse?.otpId });
            }
        }
        return res.status(200).json({ success: true, message: 'Otp Send Successfully' });
    } catch (err) {
        console.error(err);
        res.status(500).json({ success: false, message: 'Server error' });
    }
}

async function verifyOtp(req, res) {
    try {
        const { mobile, country_code, otp, ad_set_id, utm_source, ad_id } = req.body;
        if (!mobile || !country_code || !otp) return res.status(400).json({ success: false, message: 'Mobile number and otp required.' });
        const isValid = isValidMobile(mobile);
        if (!isValid) return res.status(400).json({ success: false, message: 'Enter valid mobile number.' });
        const latestRecord = await db('otpmanages').where('mobile', mobile).first();
        // console.log("latestRecord", latestRecord);
        if (!latestRecord) return res.status(400).json({ success: false, message: 'Wrong Otp' });

        const currentDate = new Date();
        if (latestRecord.attempt === 3 && latestRecord.expiry > new Date()) {
            const response = {}
            response.return = false;
            response.message = 'Your otp attempt is over. Please try after sometimes.';
            return res.status(400).json({ success: false, data: null, message: response?.message });
        }
        const update = {};
        if (latestRecord.attempt < 3) {
            update.attempt = latestRecord.attempt + 1;
        } else {
            update.attempt = 1;
        }


        const setting = await db('settings').select('otp_provider').first();
        if (country_code != '+91') {
            const response = await verifySMS(mobile, country_code, otp)
            if (!response.return) return res.status(400).json({ success: false, message: response?.message });
        }
        else if (setting?.otp_provider == 'bulksms') {
            console.log("here");
            const response = await verifySMS(mobile, country_code, otp)
            if (!response.return) return res.status(400).json({ success: false, message: response?.message });
        } else {
            const url = `http://pro.trinityservices.co.in/validateOtpApi.jsp?mobileno=${mobile}&otp=${otp}`;
            let otpResponse;
            try {
                otpResponse = await axios.get(url);
                otpResponse = otpResponse.data
                if (otpResponse?.result != "success") {
                    update.expiry = new Date(currentDate.getTime() + 4 * 60 * 60 * 1000);
                    await db('otpmanages')
                        .where('id', latestRecord?.id)
                        .update(update);
                    return res.status(400).json({ success: false, data: null, message: 'Wrong otp' });
                }
            } catch (error) {
                console.error('Acquire API failed:', error.message);
                otpResponse = null;
            }
        }

        update.attempt = 0;
        update.expiry = null;

        await db('otpmanages')
            .where('id', latestRecord?.id)
            .update(update);

        const existingPandit = await findActivePanditByMobile(mobile);
        if (existingPandit) {
            return res.status(400).json({ success: false, message: DUPLICATE_MOBILE_MSG });
        }

        let user = await findActiveOnboardingByMobile(mobile, country_code);
        if (!user) {
            try {
                [user] = await db('onboardings').insert({ mobile, country_code, step: 0, status: "number", ad_set_id, utm_source, ad_id }).returning(['id', 'mobile', 'country_code', 'step']);
            } catch (insertErr) {
                user = await findActiveOnboardingByMobile(mobile, country_code);
                if (!user) throw insertErr;
            }
        }
        // console.log("user", user);
        const token = jwt.sign({ userId: user.id, mobile: user.mobile, country_code: user.country_code }, process.env.JWT_SECRET, { expiresIn: process.env.JWT_EXPIRES_IN || '1h' });
        // hide password
        const encryptToken = encrypt(token);

        const { name, gender, profile, email, dob, city, country, experience, primary_expertise, secondary_expertise, other_working, other_working_text,
            languages, available_for,
            chat_call_rate, training_type, guru_name, certificate,
            govt_id, about, achievement_url, address, selfie, achievement_file, interview_video, device_type,
            terms, no_false, consent_profile, step = 0, application_id, remark, reject_proof, status, spell_type, spell_type_other
        } = user
        if (status == 'blocked') {
            return res.status(400).json({ success: false, message: 'Your account is blocked.' });
        }
        const response = {
            "application_id": application_id,
            "remark": remark,
            "reject_proof": reject_proof,
            "status": status,
            "step1": {
                name: name || "", profile: profile || "",
                // display_name: display_name || "",
                gender: gender || "",
                dob: dob || "",
                country_code: country_code || "", email: email || "", city: city || "", country: country || "", experience: experience || "",
                primary_expertise: primary_expertise ? deepParse(primary_expertise) : [],
                secondary_expertise: secondary_expertise ? deepParse(secondary_expertise) : [],
                other_working_text: other_working_text || "",
                other_working: other_working ? deepParse(other_working) : []
            },
            "step2": {
                languages: languages ? deepParse(languages) : [],
                available_for: available_for ? deepParse(available_for) : [],
                chat_call_rate: chat_call_rate || "",
                training_type: training_type || "",
                guru_name: guru_name || "",
                certificate: certificate ? deepParse(certificate) : [],
                spell_type: spell_type || "",
                spell_type_other: spell_type_other || "",
                // response_time: response_time || ""
            },
            "step3": {
                govt_id: govt_id ? deepParse(govt_id) : [],
                about: about || "", achievement_url: achievement_url || "",
                address: address ? deepParse(address) : [],
                selfie: selfie || "", achievement_file: achievement_file || "",
                interview_video: interview_video || "",
                device_type: device_type || ""
            },
            "step4": {
                terms: terms || "", no_false: no_false || "", consent_profile: consent_profile || ""
            }
        }

        return res.status(200).json({ success: true, data: { token: encryptToken, step, profile_data: response }, message: 'Otp Verify Successfully' });
    } catch (err) {
        console.error(err);
        res.status(500).json({ success: false, message: 'Server error' });
    }
}

function is18OrAbove(dobString) {
    const dob = new Date(dobString);
    const today = new Date();

    const age = today.getFullYear() - dob.getFullYear();
    const monthDiff = today.getMonth() - dob.getMonth();
    const dayDiff = today.getDate() - dob.getDate();

    // If birthday hasn't occurred yet this year, subtract 1 age
    const realAge = (monthDiff < 0 || (monthDiff === 0 && dayDiff < 0))
        ? age - 1
        : age;

    return realAge >= 18;
}

async function basicOnboard(req, res) {
    try {
        const { name, dob, email, gender, primary_expertise, languages, country_code, mobile, country, city, experience, secondary_expertise } = req.body
        const { files } = req
        if (!name || !dob || !email || !gender || !primary_expertise || !languages || !country_code || !mobile || !country || !city || !experience || !secondary_expertise) return res.status(400).json({ message: 'Missing params.' });
        const user = await findActiveOnboardingByMobile(mobile, country_code);
        if (!user) return res.status(400).json({ message: 'Wrong mobile number.' });
        const existingPandit = await findActivePanditByMobile(mobile);
        if (existingPandit) return res.status(400).json({ success: false, message: DUPLICATE_MOBILE_MSG });
        const orderId = Math.floor(1000000000000000 + Math.random() * 9000000000000000).toString();
        const ins = {
            name, dob, email, gender, application_id: orderId, step: 0, country, city, experience, status: "inquiry", step: 1
        }

        if (secondary_expertise) {
            ins.secondary_expertise = secondary_expertise // JSON.stringify(secondary_expertise)
        }
        if (!is18OrAbove(dob)) return res.status(400).json({ success: false, message: 'Enter DOB above 18+ year.' });

        if (files?.profile?.length > 0) {
            const image = await uploadImageToAzure('profile', files?.profile[0], 'pandit');
            ins.profile = `${process.env.AZURE_STORAGE_BASE_URL}${image?.data?.key}`;
        }
        if (languages) {
            ins.languages = languages // JSON.stringify(languages)
        }
        if (primary_expertise) {
            ins.primary_expertise = primary_expertise // JSON.stringify(primary_expertise)
        }
        const [result] = await db('onboardings').where({ id: user?.id }).update(ins).returning("*")

        // Fetch settings for app name and support email
        const settings = await db('settings').first();
        const appName = settings?.app_name || "AstroGuruji";
        const supportEmail = settings?.support_email || process.env.SUPPORT_EMAIL || "support@astroguruji.com";

        // Send welcome email with dynamic values (queued - non-blocking)
        if (email) {
            // Email is added to queue, doesn't block the request
            // Worker will automatically process all jobs from database table
            sendMail(
                email,
                "Welcome to AstroGuruji - Registration Successful",
                "welcome",
                {
                    panditName: name || "User",
                    applicationNo: orderId,
                    appName: appName,
                    supportEmail: supportEmail
                }
            ).catch(emailError => {
                console.error("❌ Error queuing welcome email:", emailError);
                console.error("Error details:", emailError.message, emailError.stack);
                // Don't fail the request if email queue fails
            });
        }
        const response = {
            "step": 1,
            "application_id": orderId,
            "remark": user?.remark || "",
            "reject_proof": user?.reject_proof || "",
            "status": user?.status || "",
            "step1": {
                name: name || "",
                profile: ins?.profile || "",
                gender: gender || "",
                dob: dob || "",
                country_code: country_code || "",
                email: email || "",
                city: city || "",
                country: country || "",
                experience: experience || "",
                primary_expertise: primary_expertise || [],
                secondary_expertise: secondary_expertise || [],
                other_working_text: "",
                other_working: []
            },
            "step2": {
                languages: languages || [],
                available_for: [],
                chat_call_rate: "",
                training_type: "",
                guru_name: "",
                certificate: [],
                // response_time: response_time || ""
            },
            "step3": {
                govt_id: [],
                about: "", achievement_url: "",
                address: [],
                selfie: "", achievement_file: "",
                interview_video: "", device_type: ""
            },
            "step4": {
                terms: "", no_false: "", consent_profile: ""
            }
        }
        return res.status(200).json({ success: true, data: response, message: 'Basic onboard Successfully' });
    } catch (err) {
        console.error(err);
        res.status(500).json({ success: false, message: 'Server error' });
    }
}

async function onboard(req, res) {
    try {
        const { name, dob, country_code, mobile, email, city, country, gender, experience, primary_expertise, secondary_expertise, other_working, other_working_text, step = 1,
            languages, available_for,
            chat_call_rate, training_type, guru_name, certificate,
            govt_id, about, achievement_url, address, achievement_file, interview_video, device_type,
            terms, no_false, consent_profile, token,
            spell_type, spell_type_other
        } = req.body;
        if (!step || !token) return res.status(400).json({ success: false, message: 'Missing params.' });

        const tokenData = decodeJWT(`Bearer ${token}`)
        if (!tokenData?.success) return res.status(400).json({ success: false, message: 'Missing params.' });
        const skill = ["signature_reading", "vedic", "tarot", "kp", "numerology", "lal_kitab", "psychic", "palmistry", "cartomancy", "prashana", "loshu_grid", "nadi", "face_reading", "horary", "life_coach", "western", "gemology", "vastu"]

        const language = ["english", "hindi", "tamil", "panjabi", "marathi", "gujarati", "bangali", "french", "odia", "telugu", "kannada", "malayalam", "sanskrit", "assamese", "german", "spanish", "marwari", "manipuri", "urdu", "sindhi", "kashmiri", "bodo", "nepali", "konkani", "maithili", "arabic", "bhojpuri", "dutch", "rajasthanii"]
        const { files } = req
        if (Number(step) == 1) {
            if (!name || !dob || !email || !city || !country || !gender || !primary_expertise || !experience) return res.status(400).json({ success: false, message: 'Missing params.' });
            // if (other_working == 'other' && !other_working_text) return res.status(400).json({ success: false, message: 'Missing params.' });
            if (!is18OrAbove(dob)) return res.status(400).json({ success: false, message: 'Enter DOB above 18+ year.' });
        }
        if (Number(step) == 2) {
            if (!languages || !available_for || !chat_call_rate || !training_type || !guru_name) return res.status(400).json({ success: false, message: 'Missing params.' });
        }
        if (Number(step) == 3) {
            if (!govt_id || !device_type) return res.status(400).json({ success: false, message: 'Missing params.' });
        }
        if (Number(step) == 4) {
            if (!terms || !no_false || !consent_profile) return res.status(400).json({ success: false, message: 'Missing params.' });
        }

        // console.log("tokenData", JSON.stringify(tokenData));
        const user = await findActiveOnboardingByMobile(tokenData?.data?.mobile, tokenData?.data?.country_code);
        if (!user) return res.status(400).json({ message: 'Wrong mobile number.' });
        const existingPandit = await findActivePanditByMobile(tokenData?.data?.mobile);
        if (existingPandit) return res.status(400).json({ success: false, message: DUPLICATE_MOBILE_MSG });
        // if (display_name) {
        //     if (display_name.length > 15) return res.status(400).json({ success: false, message: 'Max 15 character accept.' });
        //     const onboard = await db('onboardings').where({ "display_name": display_name, deleted_at: null }).whereNot({ id: user?.id }).first();
        //     const pandit = await db('pandits').where({ "display_name": display_name, deleted_at: null }).first();
        //     if (onboard || pandit) return res.status(400).json({ success: false, message: 'Display name already exist.' });
        // }

        // const selectedskill = skills.split(",").map(l => l.trim());  // ["english", "hindi"]

        // const isValidSkill = selectedskill.every(l => skill.includes(l));


        // if (!isValidSkill) return res.status(400).json({ success: false, message: 'enter valid skills.' });


        // profile_image
        const ins = {}

        if (Number(step) == 2) {
            ins.spell_type = null
            ins.spell_type_other = null
        }

        const oldStatus = await db('onboardlogs').where({ "onboard_id": Number(user?.id) }).orderBy('id', 'desc').first();
        if (oldStatus) {
            ins.status = oldStatus?.old_status
            ins.reject_proof = ""
            ins.remark = ""
        }
        if (gender) {
            ins.gender = gender
        }
        if (other_working_text) {
            ins.other_working_text = other_working_text
        }
        if (consent_profile != undefined) {
            ins.consent_profile = consent_profile
        }
        if (no_false != undefined) {
            ins.no_false = no_false
        }
        if (terms != undefined) {
            ins.terms = terms
        }
        if (achievement_url) {
            ins.achievement_url = achievement_url
            ins.achievement_file = ""
        }
        if (about) {
            ins.about = about
        }
        if (dob) {
            ins.dob = dob
        }
        // if (id_number) {
        //     ins.id_number = id_number
        // }
        if (govt_id) {
            ins.govt_id = govt_id //JSON.stringify(govt_id)
        }
        if (guru_name) {
            ins.guru_name = guru_name
        }
        if (training_type) {
            ins.training_type = training_type
        }
        // if (is_first_chat_free != undefined) {
        //     ins.is_first_chat_free = is_first_chat_free
        // }
        if (chat_call_rate) {
            const setting = await db('settings').first();
            if (setting?.chat_call_min_base_rate > chat_call_rate) {
                return res.status(400).json({ success: false, message: `Price minimum ${setting?.chat_call_min_base_rate} required.` });
            }
            if (setting?.chat_call_max_base_rate && chat_call_rate > setting?.chat_call_max_base_rate) {
                return sendError(res, `Rate maximum ${setting?.chat_call_max_base_rate} allowed.`);
            }
            ins.chat_call_rate = chat_call_rate
        }
        // if (dedicated_time) {
        //     ins.dedicated_time = dedicated_time
        // }
        // if (live_end_time) {
        //     ins.live_end_time = live_end_time
        // }
        // if (live_start_time) {
        //     ins.live_start_time = live_start_time
        // }
        // if (offer_live_session != undefined) {
        //     ins.offer_live_session = offer_live_session
        // }
        if (available_for) {
            // ins.available_for = JSON.stringify(available_for)
            ins.available_for = available_for
        }
        // if (consaltance_language) {
        //     ins.consaltance_language = JSON.stringify(consaltance_language)
        // }
        if (languages) {
            // ins.languages = JSON.stringify(languages)
            ins.languages = languages
        }
        if (address) {
            ins.address = address// JSON.stringify(address)
        }
        if (step > user?.step) {
            ins.step = step
        }
        // if (daily_horoscope != undefined) {
        //     ins.daily_horoscope = daily_horoscope
        // }
        if (other_working) {
            ins.other_working = other_working //JSON.stringify(other_working)
        }
        if (secondary_expertise) {
            ins.secondary_expertise = secondary_expertise //JSON.stringify(secondary_expertise)
        }
        if (primary_expertise) {
            ins.primary_expertise = primary_expertise //JSON.stringify(primary_expertise)
        }
        if (certificate) {
            ins.certificate = certificate //JSON.stringify(certificate)
        }
        if (device_type) {
            ins.device_type = device_type
        }
        if (interview_video) {
            ins.interview_video = interview_video
        }
        if (experience) {
            ins.experience = experience
        }
        if (country) {
            ins.country = country
        }
        if (city) {
            ins.city = city
        }
        if (email) {
            ins.email = email
        }
        // if (display_name) {
        //     ins.display_name = display_name
        // }
        // if (response_time) {
        //     ins.response_time = response_time
        // }
        if (achievement_file) {
            ins.achievement_file = achievement_file
            ins.achievement_url = ""
        }
        if (name) {
            ins.name = name
        }
        if (spell_type != undefined && spell_type !== null) {
            ins.spell_type = String(spell_type)
        }
        if (spell_type_other != undefined && spell_type_other !== null) {
            ins.spell_type_other = String(spell_type_other)
        }
        // if (phone_type) {
        //     const selected = phone_type.split(",").map(l => l.trim());
        //     ins.phone_type = phone_type ? JSON.stringify(selected) : {}
        // }
        // if (Array.isArray(selected) && selected?.length > 0) {
        //     ins.language = selected ? JSON.stringify(selected) : {}
        // }
        // if (Array.isArray(selectedskill) && selectedskill?.length > 0) {
        //     ins.skill = selectedskill ? JSON.stringify(selectedskill) : {}
        // }

        if (files?.profile?.length > 0) {
            const image = await uploadImageToAzure('profile', files?.profile[0], 'pandit');
            ins.profile = `${process.env.AZURE_STORAGE_BASE_URL}${image?.data?.key}`;
        }
        if (files?.selfie?.length > 0) {
            const image = await uploadImageToAzure('selfie', files?.selfie[0], 'document');
            ins.selfie = `${process.env.AZURE_STORAGE_BASE_URL}${image?.data?.key}`;
        }

        console.log("ins", ins);
        await db('onboardings').where({ id: user?.id }).update(ins);

        return res.status(200).json({
            success: true, message: `step${step} update Successfully`
        });
    } catch (err) {
        console.error(err);
        res.status(500).json({ success: false, message: 'Server error' });
    }
}

async function reSendOtp(req, res) {
    try {
        const { mobile, country_code } = req.body;
        if (!mobile || !country_code) return res.status(400).json({ success: false, message: 'Mobile number required.' });
        const isValid = isValidMobile(mobile);
        if (!isValid) return res.status(400).json({ success: false, message: 'Enter valid mobile number.' });
        const latestRecord = await db('otpmanages').where('mobile', mobile).where('country_code', country_code).first();
        const update = {};
        let response = {
            return: true,
            message: 'Message sent successfully',
        };
        if (latestRecord) {
            const currentDate = new Date();
            if (latestRecord?.sendattempt === 3 && latestRecord?.sendexpiry > new Date()) {
                response.return = false;
                response.message = 'Your otp attempt is over. Please try after sometimes.';
                // return response;
                return res.status(400).json({ success: response?.return, message: response?.message });
            }
            if (latestRecord.sendattempt < 3) {
                update.sendattempt = latestRecord.sendattempt + 1;
            } else {
                update.sendattempt = 1;
            }
            update.sendexpiry = new Date(currentDate.getTime() + 4 * 60 * 60 * 1000);
        }
        // const OTP = Math.floor(1000 + Math.random() * 9000);

        if (setting?.otp_provider == 'bulksms') {
            const response = await sendSMS(mobile, country_code)
            if (!response.return) return res.status(400).json({ success: false, message: response?.message });
        } else {
            const url = `http://pro.trinityservices.co.in/generateOtp.jsp?userid=${process.env.OTP_USERNAME}&key=${process.env.OTP_KEY}&mobileno=${mobile}&timetoalive=600&sms=%7Botp%7D%20is%20the%20one%20time%20password%20for%20Astroguruji%20Application.%20AstrotalkGuruji`
            let otpResponse;
            try {
                otpResponse = await axios.get(url);
                otpResponse = otpResponse.data
            } catch (error) {
                console.error('Acquire API failed:', error.message);
                otpResponse = null;
            }
            await db('otpmanages').where('mobile', mobile).where('country_code', country_code).del();
            await db('otpmanages').insert({
                'mobile': mobile, country_code: country_code, otp: otpResponse?.otpId, sendattempt: update.sendattempt || 1,
                sendexpiry: update.sendexpiry || new Date(new Date().getTime() + 4 * 60 * 60 * 1000)
            })
        }


        response.return = true;
        response.message = 'OTP Send successful.';
        // });
        return res.status(200).json({ success: response?.return, message: response?.message });
    } catch (err) {
        console.error(err);
        res.status(500).json({ success: false, message: 'Server error' });
    }
}

async function getReviewList(req, res) {
    try {
        const { panditId } = req.query;
        let page = parseInt(req.query.page) || 1;
        let limit = parseInt(req.query.limit) || 100;

        if (page < 1) page = 1;
        if (limit < 1) limit = 100;
        const offset = (page - 1) * limit;

        if (!panditId) return res.status(400).json({ success: false, message: 'Please enter pandit.' });
        const pandit = await db('pandits').where({ id: Number(panditId) }).first();

        const loginUserId = req.userId != null ? req.userId : undefined;

        // (1) status approve vadha badha record + (2) login user e jo e pandit ne review aapyu ane reject nathi eva
        const reviewWhere = function () {
            this.where('r.pandit_id', panditId).andWhere(function () {
                this.where('r.status', 'approve');
                if (loginUserId != null) {
                    this.orWhere(function () {
                        this.where('r.user_id', loginUserId).whereNot('r.status', 'reject');
                    });
                }
            });
        };

        const user = await db('reviews as r')
            .select(
                "r.id",
                "r.message",
                "r.rating",
                "r.replay",
                "r.created_at",
                "r.hide",
                "r.name",
                "r.avatar",
                "r.profile"
            )
            .where(reviewWhere)
            .orderBy('r.id', 'desc')
            .limit(limit)
            .offset(offset);

        const [{ count }] = await db('reviews as r')
            .count('* as count')
            .where(reviewWhere);
        const total = parseInt(count);
        const totalPages = Math.ceil(total / limit);

        const response = {
            page,
            limit,
            total,
            totalPages,
            results: user,
            panditDetail: {
                rating_1: pandit?.rating_1,
                rating_2: pandit?.rating_2,
                rating_3: pandit?.rating_3,
                rating_4: pandit?.rating_4,
                rating_5: pandit?.rating_5,
                total_orders: pandit?.total_orders,
            }
        }

        return res.status(200).json({ success: true, data: response, message: 'Review get Successfully' });
    } catch (err) {
        console.error(err);
        res.status(500).json({ success: false, message: 'Server error' });
    }
}

function removeMatchedUrl(data, toFind) {
    return data.map(doc => {
        const updatedDoc = { ...doc };

        Object.keys(updatedDoc).forEach(key => {
            if (Array.isArray(updatedDoc[key])) {
                updatedDoc[key] = updatedDoc[key].filter(url => url !== toFind);
            }
        });

        return updatedDoc;
    });
}


async function uploadImage(req, res) {
    try {
        let { type = 'upload', token, file } = req.body
        const { files } = req
        let url = "";
        const tokenData = decodeJWT(`Bearer ${token}`)
        if (!tokenData?.success) return res.status(400).json({ success: false, message: 'Missing params.' });

        if (type == 'upload') {
            if (files?.file?.length > 0) {
                const image = await uploadImageToAzure('file', files?.file[0], 'upload');
                url = `${process.env.AZURE_STORAGE_BASE_URL}${image?.data?.key}`;
            }
        }
        // console.log("type", type);
        if (type == 'delete') {
            if (!file) return res.status(400).json({ success: false, message: 'File URL is required.' });
            const decodedUrl = decodeURIComponent(file);

            // Get onboarding record for the user
            const onboarding = await db('onboardings')
                .where({
                    'mobile': tokenData?.data?.mobile,
                    'country_code': tokenData?.data?.country_code,
                    'deleted_at': null
                })
                .first();

            if (!onboarding) {
                return res.status(400).json({ success: false, message: 'Onboarding record not found.' });
            }

            let updated = false;
            const updateData = {};

            // Check and remove from certificate array (stringified array of URLs)
            if (onboarding.certificate) {
                try {
                    const certificateArray = deepParse(onboarding.certificate);
                    const result = certificateArray.filter(item => item !== file);
                    if (result?.length == 0) {
                        updateData.certificate = null
                    } else {
                        updateData.certificate = JSON.stringify(result)
                    }
                } catch (e) {
                    console.error('Error parsing certificate:', e);
                }
            }
            console.log("onboarding.govt_id", onboarding.govt_id);
            // Check and remove from govt_id array (array of objects with URL)
            if (onboarding.govt_id) {
                const govt_id = deepParse(onboarding.govt_id);
                const returns = removeMatchedUrl(govt_id, file)
                updateData.govt_id = JSON.stringify(returns);
            }

            if (onboarding.interview_video == file) {
                updateData.interview_video = null;
            }
            console.log("updateData", JSON.stringify(updateData));
            // Update database if URL was found and removed
            if (Object.keys(updateData).length > 0) {
                await db('onboardings')
                    .where({ id: onboarding.id })
                    .update(updateData);
            }

            // Delete file from S3
            const dd = await deleteFileFromAzure(decodedUrl);
            // console.log("dd", dd);
        }
        return res.status(200).json({ success: true, data: url, message: `Image ${type} Successfully` });
    } catch (err) {
        console.error(err);
        res.status(500).json({ success: false, message: 'Server error' });
    }
}

async function submitOnboard(req, res) {
    try {
        const { token, terms, no_false, consent_profile } = req.body
        console.log("submitOnboard req.body", req.body);
        const tokenData = decodeJWT(`Bearer ${token}`)
        if (!tokenData?.success) return res.status(400).json({ success: false, message: 'Missing params.' });
        const user = await findActiveOnboardingByMobile(tokenData?.data?.mobile, tokenData?.data?.country_code);
        if (!user) return res.status(400).json({ message: 'Wrong mobile number.' });
        const existingPandit = await findActivePanditByMobile(tokenData?.data?.mobile);
        if (existingPandit) return res.status(400).json({ success: false, message: DUPLICATE_MOBILE_MSG });

        // Check if user is on step 4
        // if (user?.step >= 3) {
        //     return res.status(400).json({ success: false, message: 'Please complete all onboard steps before submission.' });
        // }

        // Step 1 required fields - parse JSON string for primary_expertise
        let primary_expertise = [];
        try {
            primary_expertise = user?.primary_expertise ? deepParse(user.primary_expertise) : [];
        } catch (e) {
            console.error('Error parsing primary_expertise:', e);
        }

        if (!user?.name || !user?.dob || !user?.email || !user?.city || !user?.country || !user?.gender || !primary_expertise || primary_expertise.length === 0 || !user?.experience) {
            return res.status(400).json({ success: false, message: 'Please complete step 1: name, dob, email, city, country, gender, primary_expertise, and experience are required.' });
        }

        // Step 2 required fields - parse JSON strings to check if they're empty
        let languages = [];
        let available_for = [];
        let certificate = [];
        try {
            languages = user?.languages ? deepParse(user.languages) : [];
            available_for = user?.available_for ? deepParse(user.available_for) : [];
            certificate = user?.certificate ? deepParse(user.certificate) : [];
        } catch (e) {
            console.error('Error parsing JSON fields:', e);
        }

        if (!languages || languages.length === 0 || !available_for || available_for.length === 0 || !user?.chat_call_rate || !user?.training_type || !user?.guru_name) {
            return res.status(400).json({ success: false, message: 'Please complete step 2: languages, available_for, chat_call_rate, training_type, guru_name, and certificate are required.' });
        }

        // Step 3 required fields - parse JSON string to check if it's empty
        let govt_id = [];
        try {
            govt_id = user?.govt_id ? deepParse(user.govt_id) : [];
        } catch (e) {
            console.error('Error parsing govt_id:', e);
        }

        if (!govt_id || govt_id.length === 0) {
            return res.status(400).json({ success: false, message: 'Please complete step 3: govt_id is required.' });
        }

        // Validate govt_id documents based on document type
        for (const doc of govt_id) {
            const label = doc?.label?.toLowerCase() || '';

            // Aadhaar Card requires both front and back images
            if (label === 'aadhaar card' || label === 'aadhar card' || label === 'aadhar') {
                const front_image = doc?.front_image || [];
                const back_image = doc?.back_image || [];

                if (!Array.isArray(front_image) || front_image.length === 0) {
                    return res.status(400).json({ success: false, message: 'Aadhaar Card front image is required.' });
                }
                if (!Array.isArray(back_image) || back_image.length === 0) {
                    return res.status(400).json({ success: false, message: 'Aadhaar Card back image is required.' });
                }
            }
            // PAN Card requires front image
            else if (label === 'pan card' || label === 'pan') {
                const front_image = doc?.front_image || [];

                if (!Array.isArray(front_image) || front_image.length === 0) {
                    return res.status(400).json({ success: false, message: 'PAN Card front image is required.' });
                }
            }
            // Passport requires front image
            else if (label === 'passport') {
                const front_image = doc?.front_image || [];

                if (!Array.isArray(front_image) || front_image.length === 0) {
                    return res.status(400).json({ success: false, message: 'Passport front image is required.' });
                }
            }
        }

        // Step 4 required fields
        if (!terms || !no_false || !consent_profile) {
            return res.status(400).json({ success: false, message: 'Please complete step 4: terms, no_false, and consent_profile are required.' });
        }

        await db('onboardings').where({ id: user?.id }).update({ status: "inquiry", step: 4, terms: true, no_false: true, consent_profile: true })
        return res.status(200).json({ success: true, data: null, message: `Submit Successfully` });
    } catch (err) {
        console.error(err);
        res.status(500).json({ success: false, message: 'Server error' });
    }
}

const GOVT_DOC_TYPE_ALIASES = {
    'aadhaar card': ['aadhaar card', 'aadhar card', 'aadhaar', 'aadhar'],
    'pan card': ['pan card', 'pan'],
    'passport': ['passport'],
    'dl': ['dl', 'driving license', 'driving licence', 'driving license card', 'driving licence card'],
};

function normalizeDocNumber(value) {
    return String(value || '')
        .replace(/\s+/g, '')
        .replace(/-/g, '')
        .toUpperCase();
}

function resolveDocTypeNames(type) {
    const key = String(type || '').trim().toLowerCase();
    if (GOVT_DOC_TYPE_ALIASES[key]) return GOVT_DOC_TYPE_ALIASES[key];
    // allow exact labels like "Aadhaar Card"
    for (const aliases of Object.values(GOVT_DOC_TYPE_ALIASES)) {
        if (aliases.includes(key)) return aliases;
    }
    return key ? [key] : [];
}

/**
 * Verify if a govt document already exists on another onboarding / pandit
 * (excludes the caller's own mobile + country_code from token).
 * POST body: { token, type, value }
 */
async function verifyDocument(req, res) {
    try {
        const { type, value, token } = req.body || {};
        if (!token) {
            return res.status(400).json({ success: false, message: 'token is required.' });
        }
        if (!type || value === undefined || value === null || String(value).trim() === '') {
            return res.status(400).json({ success: false, message: 'type and value are required.' });
        }

        const tokenData = decodeJWT(`Bearer ${token}`);
        if (!tokenData?.success) {
            return res.status(400).json({ success: false, message: 'Invalid token.' });
        }
        const mobile = tokenData?.data?.mobile;
        const country_code = tokenData?.data?.country_code;
        if (!mobile || !country_code) {
            return res.status(400).json({ success: false, message: 'Invalid token payload.' });
        }

        const allowedTypes = ['Aadhaar Card', 'Passport', 'PAN Card', 'DL'];
        const typeNorm = String(type).trim();
        const isAllowed = allowedTypes.some((t) => t.toLowerCase() === typeNorm.toLowerCase())
            || Object.keys(GOVT_DOC_TYPE_ALIASES).includes(typeNorm.toLowerCase());
        if (!isAllowed) {
            return res.status(400).json({
                success: false,
                message: 'type must be one of: Aadhaar Card, Passport, PAN Card, DL',
            });
        }

        const typeNames = resolveDocTypeNames(typeNorm);
        const valueNorm = normalizeDocNumber(value);
        if (!valueNorm) {
            return res.status(400).json({ success: false, message: 'value is required.' });
        }

        const collectMatches = (rows, source) => {
            const matches = [];
            for (const row of rows) {
                let docs = [];
                try {
                    docs = row.govt_id ? deepParse(row.govt_id) : [];
                } catch (e) {
                    continue;
                }
                if (!Array.isArray(docs)) continue;

                for (const doc of docs) {
                    const docName = String(doc?.document_name || doc?.label || '').trim().toLowerCase();
                    const docNumber = normalizeDocNumber(doc?.document_number || doc?.value);
                    if (!docName || !docNumber) continue;
                    if (typeNames.includes(docName) && docNumber === valueNorm) {
                        matches.push({
                            source,
                            id: row.id,
                            mobile: row.mobile,
                            country_code: row.country_code,
                            display_name: row.display_name,
                            status: row.status,
                            document_name: doc.document_name || doc.label,
                            document_number: doc.document_number || doc.value,
                        });
                    }
                }
            }
            return matches;
        };

        // Exclude caller's own record — only other users' docs count as duplicate
        const excludeSelf = (qb) => {
            qb.whereNot(function () {
                this.where({ mobile, country_code });
            });
        };

        const onboardingRows = await db('onboardings')
            .select('id', 'mobile', 'country_code', 'display_name', 'status', 'govt_id')
            .whereNull('deleted_at')
            .whereNotNull('govt_id')
            .modify(excludeSelf);

        const panditRows = await db('pandits')
            .select('id', 'mobile', 'country_code', 'display_name', 'status', 'govt_id')
            .whereNull('deleted_at')
            .whereNotNull('govt_id')
            .modify(excludeSelf);

        const matches = [
            ...collectMatches(onboardingRows, 'onboarding'),
            ...collectMatches(panditRows, 'pandit'),
        ];

        if (matches.length === 0) {
            return res.status(200).json({
                success: true,
                data: { exists: false, matches: [] },
                message: 'Document not found.',
            });
        }

        return res.status(200).json({
            success: true,
            data: { exists: true, matches },
            message: 'Document already exists.',
        });
    } catch (err) {
        console.error(err);
        res.status(500).json({ success: false, message: 'Server error' });
    }
}

module.exports = { getPandits, onboard, signup, verifyOtp, reSendOtp, getPanditDetail, getReviewList, uploadImage, submitOnboard, basicOnboard, verifyDocument };
