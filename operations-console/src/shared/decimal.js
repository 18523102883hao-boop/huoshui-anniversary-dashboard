// Generated from packages/domain-core by tools/sync-catalog.mjs
export const DECIMAL_SCALE_LIMIT = 6;
const MAX_TEXT_LENGTH = 24;
export function isDecimalValue(value) {
    if (!value || typeof value !== 'object')
        return false;
    const candidate = value;
    return (typeof candidate.coefficient === 'number' &&
        Number.isSafeInteger(candidate.coefficient) &&
        typeof candidate.scale === 'number' &&
        Number.isInteger(candidate.scale) &&
        candidate.scale >= 0 &&
        candidate.scale <= DECIMAL_SCALE_LIMIT);
}
/** 去掉小数末尾的 0，让等价数值具有唯一表达（44.50 → 44.5）。 */
export function normalizeDecimal(value) {
    let coefficient = value.coefficient;
    let scale = value.scale;
    while (scale > 0 && coefficient % 10 === 0) {
        coefficient = Math.trunc(coefficient / 10);
        scale -= 1;
    }
    return { coefficient, scale };
}
export function decimalFromParts(coefficient, scale) {
    const normalized = normalizeDecimal({ coefficient, scale });
    if (!isDecimalValue(normalized)) {
        throw new RangeError('非法 DecimalValue：coefficient 必须为安全整数，scale 必须为 0..6 的整数');
    }
    return normalized;
}
/**
 * 解析十进制文本（精确、非近似）：
 * - 全角数字/符号与全角空格按兼容归一化处理；
 * - precision 为允许的小数位上限，超出返回 null（调用方应明确拒绝而不是静默四舍五入）；
 * - 支持前导 0（'007' → 7）；允许 '.5'（= 0.5）；拒绝空串、单独符号、含非数字字符的输入。
 */
export function parseDecimalText(text, precision) {
    if (typeof text !== 'string')
        return null;
    if (!Number.isInteger(precision) || precision < 0 || precision > DECIMAL_SCALE_LIMIT)
        return null;
    const normalized = normalizeNumericText(text);
    if (normalized === '' || normalized.length > MAX_TEXT_LENGTH)
        return null;
    let sign = 1;
    let body = normalized;
    if (body.startsWith('-')) {
        sign = -1;
        body = body.slice(1);
    }
    else if (body.startsWith('+')) {
        body = body.slice(1);
    }
    if (body === '')
        return null;
    const pointIndex = body.indexOf('.');
    if (pointIndex !== body.lastIndexOf('.'))
        return null;
    const integerPart = pointIndex === -1 ? body : body.slice(0, pointIndex);
    const fractionPart = pointIndex === -1 ? '' : body.slice(pointIndex + 1);
    if (fractionPart.length > precision)
        return null;
    if (!/^[0-9]*$/.test(integerPart) || !/^[0-9]*$/.test(fractionPart))
        return null;
    if (integerPart === '' && fractionPart === '')
        return null;
    const digits = `${integerPart === '' ? '0' : integerPart}${fractionPart.padEnd(precision, '0')}`;
    const coefficient = sign * Number(digits);
    if (!Number.isSafeInteger(coefficient))
        return null;
    return normalizeDecimal({ coefficient, scale: precision });
}
/** 供解析内部使用：兼容全角数字、全角符号与全角空格。 */
export function normalizeNumericText(text) {
    return text
        .normalize('NFKC')
        .replace(/[\u3000\s]+/g, '')
        .trim();
}
/**
 * 判定文本的小数位数（NFKC 归一化后）：
 * - 合法数字文本返回小数位数（0..6 之外返回 -1）；
 * - 含非数字字符、空串、多个小数点等情况返回 -1，供调用方明确拒绝而不是静默取整。
 */
export function decimalPlacesOfText(text) {
    if (typeof text !== 'string')
        return -1;
    const normalized = normalizeNumericText(text);
    if (!/^[+-]?(\d+(\.\d*)?|\.\d+)$/.test(normalized))
        return -1;
    const pointIndex = normalized.indexOf('.');
    const decimals = pointIndex === -1 ? 0 : normalized.length - pointIndex - 1;
    return decimals > DECIMAL_SCALE_LIMIT ? -1 : decimals;
}
/** 转成 JS number 仅用于展示/序列化，不得用于区间等价判断。 */
export function decimalToNumber(value) {
    return value.coefficient / 10 ** value.scale;
}
/** 精确比较：返回 -1 / 0 / 1。 */
export function compareDecimal(left, right) {
    const scale = Math.max(left.scale, right.scale);
    const leftCoefficient = left.coefficient * 10 ** (scale - left.scale);
    const rightCoefficient = right.coefficient * 10 ** (scale - right.scale);
    if (leftCoefficient < rightCoefficient)
        return -1;
    if (leftCoefficient > rightCoefficient)
        return 1;
    return 0;
}
export function decimalEquals(left, right) {
    return compareDecimal(left, right) === 0;
}
export function isZeroDecimal(value) {
    return value.coefficient === 0;
}
export function isNegativeDecimal(value) {
    return value.coefficient < 0;
}
/** 格式化为普通十进制字符串；minScale 用于补齐展示位数（不改变数值精度语义）。 */
export function formatDecimal(value, minScale = 0) {
    const scale = Math.max(value.scale, minScale);
    const padded = value.coefficient * 10 ** (scale - value.scale);
    const sign = padded < 0 ? '-' : '';
    const absolute = Math.abs(padded).toString().padStart(scale + 1, '0');
    if (scale === 0)
        return `${sign}${absolute}`;
    const integerPart = absolute.slice(0, absolute.length - scale);
    const fractionPart = absolute.slice(absolute.length - scale);
    return `${sign}${integerPart}.${fractionPart}`;
}
export function addDecimal(left, right) {
    const scale = Math.max(left.scale, right.scale);
    return decimalFromParts(left.coefficient * 10 ** (scale - left.scale) + right.coefficient * 10 ** (scale - right.scale), scale);
}
/** 精确减法：只用于比较展示差值，不参与规则区间判定。 */
export function subtractDecimal(left, right) {
    const scale = Math.max(left.scale, right.scale);
    return decimalFromParts(left.coefficient * 10 ** (scale - left.scale) - right.coefficient * 10 ** (scale - right.scale), scale);
}
/** 精确乘法：coefficient 相乘、scale 相加；溢出或超精度抛错（不静默丢精度）。 */
export function multiplyDecimal(left, right) {
    const coefficient = left.coefficient * right.coefficient;
    const scale = left.scale + right.scale;
    if (!Number.isSafeInteger(coefficient) || scale > DECIMAL_SCALE_LIMIT) {
        throw new RangeError('DecimalValue 乘法超出可表示精度');
    }
    return normalizeDecimal({ coefficient, scale });
}
/**
 * 开区间 (left, right) 内是否存在精度为 precision 的可表示数值（10^(−precision) 的整数倍）。
 * 用于空档审计：相邻边界 93.1→93.2 在精度 0.1 下无可表示数值，不属于可落值的空档；
 * 而 93.1→93.3 在精度 0.1 下存在 93.2，属于真实空档。
 * left >= right 时返回 false。
 */
export function hasRepresentableValueBetween(left, right, precision) {
    if (!Number.isInteger(precision) || precision < 0 || precision > DECIMAL_SCALE_LIMIT) {
        throw new RangeError(`非法 precision：${precision}`);
    }
    if (compareDecimal(left, right) >= 0)
        return false;
    const scale = Math.max(left.scale, right.scale, precision);
    const leftCoefficient = left.coefficient * 10 ** (scale - left.scale);
    const rightCoefficient = right.coefficient * 10 ** (scale - right.scale);
    const step = 10 ** (scale - precision);
    const firstMultiple = (Math.floor(leftCoefficient / step) + 1) * step;
    return firstMultiple < rightCoefficient;
}
