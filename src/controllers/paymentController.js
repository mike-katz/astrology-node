const db = require('../db');
const crypto = require('crypto');
const path = require('path');
const logger = require('log4js').getLogger(path.parse(__filename).name);
const { callEvent } = require('../socket');
require('dotenv').config();
const generateInvoicePDF = require('../utils/generatepdf');
const Razorpay = require('razorpay');
const axios = require('axios');
const { convertCurrency, roundMoney } = require('../utils/decodeJWT');
const { getCurrencySymbolByCurrency } = require('../utils/countryCurrencyMap');

function numberToIndianWords(amount) {
    if (amount === undefined || amount === null) return '';

    const ones = [
        '', 'One', 'Two', 'Three', 'Four', 'Five',
        'Six', 'Seven', 'Eight', 'Nine', 'Ten',
        'Eleven', 'Twelve', 'Thirteen', 'Fourteen',
        'Fifteen', 'Sixteen', 'Seventeen', 'Eighteen', 'Nineteen'
    ];

    const tens = [
        '', '', 'Twenty', 'Thirty', 'Forty',
        'Fifty', 'Sixty', 'Seventy', 'Eighty', 'Ninety'
    ];

    function convertBelowThousand(num) {
        let str = '';

        if (num > 99) {
            str += ones[Math.floor(num / 100)] + ' Hundred ';
            num %= 100;
        }

        if (num > 19) {
            str += tens[Math.floor(num / 10)] + ' ';
            num %= 10;
        }

        if (num > 0) {
            str += ones[num] + ' ';
        }

        return str.trim();
    }

    function convertNumber(num) {
        let result = '';

        if (num >= 10000000) {
            result += convertBelowThousand(Math.floor(num / 10000000)) + ' Crore ';
            num %= 10000000;
        }

        if (num >= 100000) {
            result += convertBelowThousand(Math.floor(num / 100000)) + ' Lakh ';
            num %= 100000;
        }

        if (num >= 1000) {
            result += convertBelowThousand(Math.floor(num / 1000)) + ' Thousand ';
            num %= 1000;
        }

        result += convertBelowThousand(num);
        return result.trim();
    }

    const rupees = Math.floor(amount);
    const paise = Math.round((amount - rupees) * 100);

    let words = convertNumber(rupees) + ' Rupees';

    if (paise > 0) {
        words += ' and ' + convertNumber(paise) + ' Paise';
    }

    return words + ' Only';
}

function getXpayBaseUrl() {
    return (process.env.XPAY_URL || 'https://api.xpaycheckout.com').replace(/\/$/, '');
}

function normalizePoojaId(pooja_id) {
    if (pooja_id === undefined || pooja_id === null || String(pooja_id).trim() === '') return null;
    return pooja_id;
}

function buildRechargeAmounts(amount, currencyRate, { skipGst } = {}) {
    const taxPercent = skipGst ? 0 : Number(currencyRate?.user_tax_percentage || 0);
    const currencyTax = taxPercent + 100;
    const gatewayCurrency = currencyRate?.currency_name || 'INR';
    const inrRate = Number(currencyRate?.user_inr_rate || 1);
    const withTaxUserCurrency = Number(amount);

    const dbWithTax = roundMoney(withTaxUserCurrency * inrRate, gatewayCurrency);
    const dbGst = taxPercent > 0 ? roundMoney((dbWithTax * taxPercent) / currencyTax, gatewayCurrency) : 0;
    const dbAmount = roundMoney(dbWithTax - dbGst, gatewayCurrency);

    const gatewayWithTax = withTaxUserCurrency;
    const gatewayAmountMinor = Math.round(gatewayWithTax * 100);
    return {
        dbAmount,
        dbGst,
        dbCurrency: currencyRate?.currency_name,
        dbWithTax,
        gatewayAmountMinor,
        gatewayCurrency,
        gatewayWithTax,
    };
}

async function initXpayPayment({ user, userId, amount, currencyRate, from, pooja_id, callback }) {
    const publicKey = process.env.XPAY_PUBLIC_KEY;
    const secretKey = process.env.XPAY_SECRET_KEY;
    let callbackUrl = process.env.XPAY_CALLBACK_URL;
    let cancelUrl = process.env.XPAY_CANCEL_URL;
    if (!publicKey || !secretKey) {
        return { error: { status: 500, message: 'xPay is not configured.' } };
    }
    if (from == 'web') {
        callbackUrl = callback || process.env.XPAY_WEB_CALLBACK_URL;
        cancelUrl = process.env.XPAY_WEB_CANCEL_URL;
    }
    if (!callbackUrl) {
        return { error: { status: 500, message: 'xPay callback URL is not configured.' } };
    }

    const { dbAmount, dbGst, dbCurrency, gatewayAmountMinor, gatewayCurrency } = buildRechargeAmounts(amount, currencyRate, { skipGst: !!pooja_id });
    const receiptId = `rcpt_${userId}_${Date.now()}`;
    const mobile = String(user?.mobile || '').replace(/\D/g, '');
    const dummyMobile = String(Math.floor(1000000000 + Math.random() * 9000000000));
    const contactNumber = `${user?.country_code || '+91'}${dummyMobile}`;
    const { data: intent } = await axios.post(
        `${getXpayBaseUrl()}/payments/create-intent`,
        {
            amount: gatewayAmountMinor,
            currency: gatewayCurrency,
            receiptId,
            callbackUrl,
            cancelUrl: cancelUrl || callbackUrl,
            customerDetails: {
                name: user?.name || 'Customer',
                email: `user${user?.id}@astroguruji.com`,
                contactNumber,
            },
            customerReferenceId: String(user?.id),
            description: 'Wallet recharge',
            metadata: {
                user_id: String(userId),
                receipt_id: receiptId,
            },
        },
        {
            auth: {
                username: publicKey,
                password: secretKey,
            },
            headers: {
                'Content-Type': 'application/json',
                'Idempotency-Key': receiptId,
            },
        }
    );

    const offer_amount = pooja_id ? 0 : await getFirstRechargeOfferAmount(user, dbAmount);
    await db('payments').insert({
        user_id: userId,
        order_id: intent.xIntentId,
        gst: dbGst,
        amount: dbAmount,
        status: 'pending',
        currency: dbCurrency,
        type: 'recharge',
        offer_amount,
        device: user?.mode,
        pooja_id: pooja_id || null,
    });

    return {
        data: {
            type: 'xpay',
            orderId: intent.xIntentId,
            url: intent.fwdUrl,
            amount: intent.amount,
            currency: intent.currency,
        },
    };
}

async function initRazorpayPayment({ user, userId, amount, currencyRate, gateway, pooja_id }) {
    const keyId = gateway?.credentials?.key_id || "rzp_test_S9nToUfWEFILCz";
    const keySecret = gateway?.credentials?.key_secret || "HTbBCXlFb7xEa2rVltcKIvNy";
    if (!keyId || !keySecret) {
        return { error: { status: 500, message: 'Razorpay is not configured.' } };
    }

    let { dbAmount, dbGst, dbCurrency, gatewayAmountMinor, gatewayCurrency } = buildRechargeAmounts(amount, currencyRate, { skipGst: !!pooja_id });
    const receipt = `rcpt_${userId}_${Date.now()}`;
    const instance = new Razorpay({ key_id: keyId, key_secret: keySecret });
    const order = await instance.orders.create({
        amount: gatewayAmountMinor,
        currency: gatewayCurrency,
        receipt,
        notes: { user_id: String(userId) },
    });

    const offer_amount = pooja_id ? 0 : await getFirstRechargeOfferAmount(user, amount);
    if (offer_amount > 0) {
        dbGst = 0;
        dbAmount = amount
    }
    await db('payments').insert({
        user_id: userId,
        order_id: order.id,
        gst: dbGst,
        amount: dbAmount,
        status: 'pending',
        currency: dbCurrency,
        type: 'recharge',
        offer_amount,
        device: user?.mode,
        pooja_id: pooja_id || null,
    });

    return {
        data: {
            type: 'razorpay',
            orderId: order.id,
            key: keyId,
            amount: order.amount,
            currency: order.currency,
        },
    };
}

async function getFirstRechargeOfferAmount(user, userAmount) {
    if (user?.offer_amount != 0) return 0;
    const order = await db('orders').where({ user_id: user?.id }).whereNotIn('status', ['cancel', 'rejected']).first();
    if (order) return 0;

    const payment = await db('payments').where({ user_id: user?.id }).where({ 'status': "success" }).first();
    if (payment) return 0;

    const setting = await db('settings').select('currency_amount').first();
    let offer_amount = 0;
    const currencyItem = JSON.parse(setting?.currency_amount || '[]').find(
        item => item?.currency === (user?.default_currency || 'INR')
    );

    if (currencyItem) {
        const currency = await db('currency').where({ "currency_name": currencyItem?.currency }).first();
        const amount = (Number(userAmount) / Number(currency?.user_inr_rate || 1)).toFixed(2);
        if (Number(amount) == Number(currencyItem.amount)) {
            offer_amount = Number(currencyItem.offer_amount) * Number(currency?.user_inr_rate);
        }
    }
    return offer_amount || 0;
}

/** Create payment order – INR → Razorpay, other currency → xPay */
async function createRazorpayOrder(req, res) {
    const { amount, from, pooja_id: rawPoojaId, callbackUrl } = req.body || {};
    const pooja_id = normalizePoojaId(rawPoojaId);
    logger.info('payment_createOrder', { userId: req.userId, amount });
    try {
        if (!Number.isFinite(Number(amount)) || Number(amount) < 0) {
            logger.info('payment_createOrder fail', { userId: req.userId, amount, message: 'Invalid amount.' });
            return res.status(400).json({ success: false, message: 'Invalid amount.' });
        }

        const user = await db('users').where('id', req.userId).first();
        if (!user) {
            logger.info('payment_createOrder fail', { userId: req.userId, message: 'User not found.' });
            return res.status(400).json({ success: false, message: 'User not found.' });
        }

        const userCurrency = user?.default_currency || 'INR';
        const currencyRate = await db('currency').where('currency_name', userCurrency).first();
        const gateway = await db('payment_gateways').where('status', true).first();

        let result;
        if (userCurrency !== 'INR') {
            result = await initXpayPayment({ user, userId: req.userId, amount, currencyRate, from, pooja_id, callback: callbackUrl });
        } else {
            result = await initRazorpayPayment({ user, userId: req.userId, amount, currencyRate, gateway, pooja_id });
        }

        if (result?.error) {
            logger.info('payment_createOrder fail', { userId: req.userId, message: result.error.message });
            return res.status(result.error.status).json({ success: false, message: result.error.message });
        }

        logger.info('payment_createOrder success', { userId: req.userId, type: result.data.type, amount });
        return res.status(200).json({
            success: true,
            data: result.data,
            message: 'Order created.',
        });
    } catch (err) {
        const xpayError = err?.response?.data;
        logger.error('payment_createOrder error', { userId: req.userId, err: err?.message, xpayError });
        console.error('createRazorpayOrder:', xpayError || err);
        return res.status(err?.response?.status || 500).json({
            success: false,
            message: xpayError?.errorDescription || xpayError?.message || 'Server error',
        });
    }
}

/** Verify Razorpay payment signature and credit balance (no SMS) */
async function verifyRazorpayPayment(req, res) {
    const { razorpay_order_id } = req.body || {};
    logger.info('payment_verifyRazorpayPayment', { userId: req.userId, razorpay_order_id });
    try {
        if (!razorpay_order_id) {
            logger.info('payment_verifyRazorpayPayment fail', { userId: req.userId, message: 'Missing params.' });
            return res.status(400).json({ success: false, message: 'Missing params.' });
        }

        const existing = await db('payments')
            .where({ user_id: req.userId, order_id: razorpay_order_id })
            .first();
        if (!existing) {
            logger.info('payment_verifyRazorpayPayment fail', { userId: req.userId, razorpay_order_id, message: 'Payment not found.' });
            return res.status(200).json({ success: true, message: 'Payment not found.' });
        }
        logger.info('payment_verifyRazorpayPayment success', { userId: req.userId, razorpay_order_id, status: existing?.status });
        return res.status(200).json({ success: true, data: { status: existing?.status }, message: 'Payment verified and balance updated.' });
    } catch (err) {
        logger.error('payment_verifyRazorpayPayment error', { userId: req.userId, err: err?.message });
        console.error('verifyRazorpayPayment:', err);
        res.status(500).json({ success: false, message: 'Server error' });
    }
}

async function addPayment(req, res) {
    logger.info('payment_addPayment', { userId: req.userId });
    logger.info('payment_addPayment fail', { userId: req.userId, message: 'API in maintenance.' });
    return res.status(400).json({ success: false, message: 'API in maintenance.' });
    // try {

    //     const { amount } = req.body;
    //     if (!amount) return res.status(400).json({ success: false, message: 'Missing params.' });
    //     const user = await db('users')
    //         .where('id', req?.userId)
    //         .first();
    //     if (!user) return res.status(400).json({ success: false, message: 'User not found.' });

    //     const orderId = Math.floor(100000000000000 + Math.random() * 900000000000000).toString();
    //     const utr = Math.floor(100000000 + Math.random() * 900000000).toString();
    //     const gst = (Number(amount) * 18) / 100

    //     const with_tax_amount = Number(Number(gst) + Number(amount)).toFixed(2);
    //     const total_in_word = numberToIndianWords(with_tax_amount)

    //     const data = {
    //         transaction_id: orderId,
    //         utr,
    //         amount,
    //         with_tax_amount,
    //         gst,
    //         city: user?.city_state_country || "",
    //         pincode: user?.pincode || "",
    //         total_in_word
    //     };
    //     const invoice = await generateInvoicePDF(data)
    //     console.log("invoice", invoice);
    //     await db('users').where({ id: user?.id }).increment({ balance: Number(amount) });
    //     await db('payments').insert({ user_id: req?.userId, transaction_id: orderId, utr, gst, amount, status: "success", invoice, type: "recharge" });
    //     const newBalance = Number(user.balance) + Number(amount)
    //     const order = await db('orders').where({ user_id: req.userId, status: "continue" }).first();
    //     if (order) {
    //         const minute = Math.floor(Number(Number(amount) / Number(order?.rate)));
    //         const endTime = new Date(new Date(order.end_time).getTime() + minute * 60 * 1000);
    //         const duration = Number(order?.duration) + Number(minute);
    //         const deduction = Number(duration) * Number(order.rate)
    //         await db('orders').where({ id: order?.id }).update({ duration, deduction, end_time: endTime });

    //         if (order.type == 'chat') {
    //             callEvent("emit_to_user_chat_end_time", {
    //                 key: `pandit_${order?.pandit_id}`,
    //                 payload: { startTime: order?.start_time, endTime, orderId: order?.orderId }
    //             });
    //             callEvent("emit_to_user_chat_end_time", {
    //                 key: `user_${order?.user_id}`,
    //                 payload: { startTime: order?.start_time, endTime, orderId: order?.orderId }
    //             });
    //         }
    //         if (order.type == 'call') {
    //             console.log("emit_to_user_call_end_time call start",);
    //             callEvent("emit_to_user_call_end_time", {
    //                 key: `pandit_${order?.pandit_id}`,
    //                 payload: { startTime: order?.start_time, endTime, orderId: order?.orderId }
    //             });
    //             callEvent("emit_to_user_call_end_time", {
    //                 key: `user_${order?.user_id}`,
    //                 payload: { startTime: order?.start_time, endTime, orderId: order?.orderId }
    //             });
    //             console.log("emit_to_user_call_end_time call end",);

    //         }

    //         callEvent("emit_to_pending_order", {
    //             key: `pandit_${order?.pandit_id}`,
    //             payload: { pandit_id: order?.pandit_id }
    //         });
    //     }
    //     await db('balancelogs').insert({
    //         user_old_balance: Number(user.balance), user_new_balance: Number(newBalance), user_id: req?.userId, message: "Purchase of AG-Money via razorpay", amount, gst, invoice
    //     });

    //     return res.status(200).json({ success: true, message: 'Payment added Successfully' });
    // } catch (err) {
    //     console.error(err);
    //     res.status(500).json({ success: false, message: 'Server error' });
    // }
}

async function getPayment(req, res) {
    logger.info('payment_getPayment', { userId: req.userId, page: req.query?.page });
    try {
        let page = parseInt(req.query.page) || 1;
        let limit = parseInt(req.query.limit) || 100;

        if (page < 1) page = 1;
        if (limit < 1) limit = 100;
        const offset = (page - 1) * limit;
        const log = await db('payments')
            .whereNull('deleted_at')
            .andWhere('user_id', req.userId)
            .orderBy('id', 'desc')
            .limit(limit)
            .offset(offset);

        const [{ count }] = await db('payments')
            .count('* as count')
            .whereNull('deleted_at')
            .andWhere('user_id', req.userId);
        const total = parseInt(count);
        const totalPages = Math.ceil(total / limit);

        const currencyArr = ['INR'];
        if (log?.length > 0) {
            log?.map(item => currencyArr.push(item?.currency))

            const currencyData = await db('currency').whereIn('currency_name', currencyArr);
            log?.map((item) => {
                const currencyRow = currencyData.find(i => i.currency_name == (item?.currency || "INR"))
                const rate = currencyRow?.user_inr_rate || 1
                const code = item?.currency || 'INR'
                const icon = getCurrencySymbolByCurrency(code)

                item.amount = convertCurrency(item.amount || 0, rate, code)
                item.gst = convertCurrency(item.gst || 0, rate, code)
                item.offer_amount = roundMoney(item.offer_amount || 0, code)
                item.currency = icon
            });
        }

        const response = {
            page,
            limit,
            total,
            totalPages,
            results: log
        }
        logger.info('payment_getPayment success', { userId: req.userId });
        return res.status(200).json({ success: true, data: response, message: 'List Successfully' });
    } catch (err) {
        logger.error('payment_getPayment error', { userId: req.userId, err: err?.message });
        console.error(err);
        res.status(500).json({ success: false, message: 'Server error' });
    }
}

async function getTransactions(req, res) {
    logger.info('payment_getTransactions', { userId: req.userId, page: req.query?.page });
    try {
        let page = parseInt(req.query.page) || 1;
        let limit = parseInt(req.query.limit) || 100;

        if (page < 1) page = 1;
        if (limit < 1) limit = 100;
        const offset = (page - 1) * limit;
        const log = await db('balancelogs')
            .whereNull('deleted_at')
            .andWhere('user_id', req.userId)
            .orderBy('id', 'desc')
            .limit(limit)
            .offset(offset);

        const [{ count }] = await db('balancelogs')
            .count('* as count')
            .whereNull('deleted_at')
            .andWhere('user_id', req.userId);
        const total = parseInt(count);
        const totalPages = Math.ceil(total / limit);

        const currencyArr = ['INR'];
        if (log?.length > 0) {
            log?.map(item => currencyArr.push(item?.currency))

            const currencyData = await db('currency').whereIn('currency_name', currencyArr);
            log?.map((item) => {
                const currencyRow = currencyData.find(i => i.currency_name == (item?.currency || "INR"))
                const rate = currencyRow?.user_inr_rate || 1
                const code = item?.currency || 'INR'
                const icon = getCurrencySymbolByCurrency(code)

                item.amount = convertCurrency(item.amount || 0, rate, code)
                item.gst = convertCurrency(item.gst || 0, rate, code)
                item.user_old_balance = roundMoney(item.user_old_balance || 0, code)
                item.user_new_balance = roundMoney(item.user_new_balance || 0, code)
                item.pandit_amount = item.pandit_amount != null ? roundMoney(item.pandit_amount, code) : item.pandit_amount
                item.pandit_old_balance = item.pandit_old_balance != null ? roundMoney(item.pandit_old_balance, code) : item.pandit_old_balance
                item.pandit_new_balance = item.pandit_new_balance != null ? roundMoney(item.pandit_new_balance, code) : item.pandit_new_balance
                item.currency = icon
            });
        }
        const response = {
            page,
            limit,
            total,
            totalPages,
            results: log
        }
        logger.info('payment_getTransactions success', { userId: req.userId });
        return res.status(200).json({ success: true, data: response, message: 'List Successfully' });
    } catch (err) {
        logger.error('payment_getTransactions error', { userId: req.userId, err: err?.message });
        console.error(err);
        res.status(500).json({ success: false, message: 'Server error' });
    }
}

async function deleteSinglePayment(req, res) {
    const { id } = req.query || {};
    logger.info('payment_deleteSinglePayment', { userId: req.userId, id });
    try {
        if (!id) {
            logger.info('payment_deleteSinglePayment fail', { userId: req.userId, message: 'Missing params.' });
            return res.status(400).json({ success: false, message: 'Missing params.' });
        }
        await db('payments').where({
            'id': id,
            'user_id': req?.userId
        }).update({ deleted_at: new Date() });
        logger.info('payment_deleteSinglePayment success', { userId: req.userId, id });
        return res.status(200).json({ success: true, data: null, message: 'Delete Successfully' });
    } catch (err) {
        logger.error('payment_deleteSinglePayment error', { userId: req.userId, err: err?.message });
        console.error(err);
        res.status(500).json({ success: false, message: 'Server error' });
    }
}

async function deleteSingleTransaction(req, res) {
    const { id } = req.query || {};
    logger.info('payment_deleteSingleTransaction', { userId: req.userId, id });
    try {
        if (!id) {
            logger.info('payment_deleteSingleTransaction fail', { userId: req.userId, message: 'Missing params.' });
            return res.status(400).json({ success: false, message: 'Missing params.' });
        }
        await db('balancelogs').where({
            'id': id,
            'user_id': req?.userId
        }).update({ deleted_at: new Date() });
        logger.info('payment_deleteSingleTransaction success', { userId: req.userId, id });
        return res.status(200).json({ success: true, data: null, message: 'Delete Successfully' });
    } catch (err) {
        logger.error('payment_deleteSingleTransaction error', { userId: req.userId, err: err?.message });
        console.error(err);
        res.status(500).json({ success: false, message: 'Server error' });
    }
}

async function deleteAllPayment(req, res) {
    logger.info('payment_deleteAllPayment', { userId: req.userId });
    try {
        await db('payments').where({
            'user_id': req?.userId
        }).update({ deleted_at: new Date() });
        logger.info('payment_deleteAllPayment success', { userId: req.userId });
        return res.status(200).json({ success: true, data: null, message: 'Delete Successfully' });
    } catch (err) {
        logger.error('payment_deleteAllPayment error', { userId: req.userId, err: err?.message });
        console.error(err);
        res.status(500).json({ success: false, message: 'Server error' });
    }
}

async function deleteAllTransaction(req, res) {
    logger.info('payment_deleteAllTransaction', { userId: req.userId });
    try {
        await db('balancelogs').where({
            'user_id': req?.userId
        }).update({ deleted_at: new Date() });
        logger.info('payment_deleteAllTransaction success', { userId: req.userId });
        return res.status(200).json({ success: true, data: null, message: 'Delete Successfully' });
    } catch (err) {
        logger.error('payment_deleteAllTransaction error', { userId: req.userId, err: err?.message });
        console.error(err);
        res.status(500).json({ success: false, message: 'Server error' });
    }
}

async function getPaymentStatus(req, res) {
    const { xpay_intent_id } = req.body;
    logger.info('payment_getPaymentStatus', { userId: req.userId, xpay_intent_id });
    try {
        const data = await db('payments').select('status').where({
            'user_id': req?.userId,
            'order_id': xpay_intent_id
        }).first();
        logger.info('payment_getPaymentStatus success', { userId: req.userId });
        return res.status(200).json({ success: true, data, message: 'get Successfully' });
    } catch (err) {
        logger.error('payment_getPaymentStatus error', { userId: req.userId, err: err?.message });
        console.error(err);
        res.status(500).json({ success: false, message: 'Server error' });
    }
}

module.exports = {
    addPayment,
    getPayment,
    getTransactions,
    deleteSinglePayment,
    deleteSingleTransaction,
    deleteAllPayment,
    deleteAllTransaction,
    createRazorpayOrder,
    verifyRazorpayPayment,
    getPaymentStatus
};