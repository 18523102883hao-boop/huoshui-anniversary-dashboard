// Generated from packages/domain-core by tools/sync-catalog.mjs
import { decimalFromParts, formatDecimal, isNegativeDecimal, isZeroDecimal, normalizeNumericText, parseDecimalText } from './decimal.js';
export function parseAssessmentAttemptValue(rawText, definition) {
    const options = definition.choiceOptions;
    if (definition.inputFormat !== 'choice' || !options?.length)
        return parseAttemptRawInput(rawText, definition);
    const choice = rawText.trim();
    if (!options.includes(choice))
        return fail('INVALID_FORMAT', `请选择${options.join('、')}中的一项`);
    return { ok: true, value: null, interpretation: choice };
}
const UNIT_LABELS = {
    s: '秒',
    m: '米',
    cm: '厘米',
    kg: '公斤',
    count: '次',
    ml: '毫升',
    bmi: 'BMI'
};
function fail(code, message) {
    return { ok: false, code, message };
}
/** 解析一个测次的原始输入文本。 */
export function parseAttemptRawInput(rawText, definition) {
    const text = typeof rawText === 'string' ? rawText : '';
    const trimmed = text.normalize('NFKC').replace(/\u3000/g, ' ').trim();
    const compact = normalizeNumericText(trimmed);
    if (definition.inputFormat === 'choice' || definition.valueType === 'observation') {
        return fail('NON_NUMERIC_PROJECT', '该项目的取值是观察量规选项，不走数值解析');
    }
    if (compact === '')
        return fail('EMPTY', '未填写数值');
    if (compact === '-' || compact === '.' || compact === '-.' || compact === '+') {
        return fail('EDITING', '正在编辑，尚未形成完整数值');
    }
    let parsed;
    let interpretation;
    switch (definition.inputFormat) {
        case 'jump_reach_pair': {
            const match = /^(\d{1,3}(?:\.\d)?)[/](\d{1,3}(?:\.\d)?)$/.exec(compact);
            if (!match)
                return fail('INVALID_FORMAT', '请填写站立摸高/跳起摸高，两项均为厘米，最多一位小数');
            const standing = Math.round(Number(match[1]) * 10);
            const jumping = Math.round(Number(match[2]) * 10);
            if (standing <= 0 || jumping < standing)
                return fail('INVALID_FORMAT', '站立摸高须大于0，跳起摸高不能低于站立摸高');
            parsed = decimalFromParts(jumping - standing, 1);
            interpretation = `站立${match[1]}厘米，跳起${match[2]}厘米，高度差${formatDecimal(parsed, 0)}厘米`;
            break;
        }
        case 'integer': {
            if (compact.includes('.'))
                return fail('INVALID_FORMAT', '该项目只接受整数');
            parsed = parseDecimalText(compact, 0);
            if (!parsed)
                return fail('INVALID_FORMAT', '不是有效的整数');
            interpretation = formatWithUnit(parsed, definition);
            break;
        }
        case 'decimal':
        case 'signed_decimal': {
            if (definition.inputFormat === 'decimal' && compact.startsWith('-')) {
                return fail('NEGATIVE_NOT_ALLOWED', '该项目不接受负值');
            }
            parsed = parseDecimalText(compact, definition.inputPrecision);
            if (!parsed) {
                const overPrecision = /[0-9]*\.[0-9]+/.test(compact) &&
                    (compact.split('.')[1] ?? '').length > definition.inputPrecision;
                return overPrecision
                    ? fail('OUT_OF_PRECISION', `最多允许 ${definition.inputPrecision} 位小数，请输入更精确度以内的数值`)
                    : fail('INVALID_FORMAT', '不是有效的十进制数值');
            }
            interpretation = formatWithUnit(parsed, definition);
            break;
        }
        case 'decimal_seconds':
        case 'minutes_seconds': {
            const secondsResult = parseSecondsInput(compact, definition);
            if (!secondsResult.ok)
                return secondsResult;
            parsed = secondsResult.value;
            interpretation = secondsResult.interpretation;
            break;
        }
        default:
            return fail('INVALID_FORMAT', '未知的输入格式');
    }
    if (isNegativeDecimal(parsed) && !definition.allowsNegative) {
        return fail('NEGATIVE_NOT_ALLOWED', '该项目不接受负值');
    }
    if (isZeroDecimal(parsed) && !definition.allowsZero) {
        return fail('ZERO_NOT_ALLOWED', '该项目不允许 0 作为测量值；未测请使用“未测试”状态');
    }
    return { ok: true, value: parsed, interpretation };
}
/** 分秒解析：明确的 M:SS / M分SS秒；或按定义允许的纯秒输入。 */
function parseSecondsInput(compact, definition) {
    const minuteSecondMatch = compact.match(/^([0-9]{1,3})(?::|分)([0-9]{0,2})(?:\.([0-9]{1,2}))?(?:秒)?$/);
    if (minuteSecondMatch) {
        const minutes = Number(minuteSecondMatch[1]);
        const secondsWhole = minuteSecondMatch[2] === '' ? 0 : Number(minuteSecondMatch[2]);
        const fraction = minuteSecondMatch[3] ?? '';
        if (secondsWhole >= 60)
            return fail('SECONDS_OUT_OF_RANGE', '秒必须小于 60');
        if (fraction.length > definition.inputPrecision) {
            return fail('OUT_OF_PRECISION', `秒的小数位最多 ${definition.inputPrecision} 位`);
        }
        // 精确合成：整秒部分 × 10^p 加上补齐到 p 位的小数部分（'5' → '50'，'05' → '05'）。
        const fractionDigits = fraction.padEnd(definition.inputPrecision, '0');
        const withFraction = decimalFromParts((minutes * 60 + secondsWhole) * 10 ** definition.inputPrecision + (fractionDigits === '' ? 0 : Number(fractionDigits)), definition.inputPrecision);
        return {
            ok: true,
            value: withFraction,
            interpretation: `${formatDecimal(withFraction, 0)} 秒（${minutes}分${String(secondsWhole).padStart(2, '0')}${fraction ? `.${fraction}` : ''}秒）`
        };
    }
    if (compact.includes(':') || compact.includes('分') || compact.includes('秒')) {
        return fail('INVALID_FORMAT', '分秒格式应为 1:30 或 1分30秒，且秒小于 60');
    }
    if (compact.includes('.')) {
        const fraction = compact.split('.')[1] ?? '';
        if (fraction.length > definition.inputPrecision) {
            return fail('OUT_OF_PRECISION', `秒的小数位最多 ${definition.inputPrecision} 位`);
        }
    }
    const parsed = parseDecimalText(compact, definition.inputPrecision);
    if (!parsed) {
        return fail('INVALID_FORMAT', '不是有效的秒数');
    }
    if (isNegativeDecimal(parsed))
        return fail('NEGATIVE_NOT_ALLOWED', '时间不接受负值');
    if (definition.inputFormat === 'minutes_seconds' && compact.includes('.')) {
        // '1.30' 这类无冒号小数按“秒”解析，但必须在预览中解释清楚，避免误读为 1分30秒。
        return {
            ok: true,
            value: parsed,
            interpretation: `${formatDecimal(parsed, 0)} 秒（按秒解析；如指分秒请用 1:30 或 1分30秒）`
        };
    }
    return {
        ok: true,
        value: parsed,
        interpretation: `${formatDecimal(parsed, 0)} 秒`
    };
}
function formatWithUnit(value, definition) {
    const unit = definition.canonicalUnit ? UNIT_LABELS[definition.canonicalUnit] : '';
    return `${formatDecimal(value, 0)}${unit}`;
}
