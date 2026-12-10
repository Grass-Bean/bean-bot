/** Truncate to a UTF-16 code-unit budget without splitting a surrogate pair. */
export function truncateUtf16(value: string, maxLength: number): string {
    if (value.length <= maxLength) return value;
    if (maxLength <= 0) return '';
    let end = maxLength - 1;
    if (end > 0 && /[\uD800-\uDBFF]/.test(value[end - 1]) && /[\uDC00-\uDFFF]/.test(value[end])) end--;
    return `${value.slice(0, end)}…`;
}
