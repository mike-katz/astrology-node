const { convertCurrency, roundMoney } = require('./decodeJWT');
const { applyRateMultiplier, getUserRateMultiplier } = require('./rateMultiplier');

/**
 * Same rate user sees on pandit list/detail (user currency).
 * INR → whole number; others → 2 decimals.
 * Formula: convertCurrency(baseInr * multiplier, pandit_inr_rate, currency)
 */
function getDisplayPanditRate(inrAmount, userOrMultiplier, panditInrRate, currency) {
    return convertCurrency(
        applyRateMultiplier(inrAmount, getUserRateMultiplier(userOrMultiplier)),
        panditInrRate || 1,
        currency
    );
}

/**
 * Wallet cut rate from the display rate.
 * displayRate * user_inr_rate — INR whole; others 2 decimals.
 */
function getWalletPanditRate(inrAmount, userOrMultiplier, panditInrRate, userInrRate, currency) {
    const displayRate = getDisplayPanditRate(inrAmount, userOrMultiplier, panditInrRate, currency);
    return roundMoney(Number(displayRate) * Number(userInrRate || 1), currency);
}

module.exports = {
    getDisplayPanditRate,
    getWalletPanditRate,
};
