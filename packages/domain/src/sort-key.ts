const DIGITS = "0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz";

function integerLength(head: string): number {
  if (head >= "a" && head <= "z") {
    return head.charCodeAt(0) - "a".charCodeAt(0) + 2;
  }
  if (head >= "A" && head <= "Z") {
    return "Z".charCodeAt(0) - head.charCodeAt(0) + 2;
  }
  throw new Error("Invalid sort key");
}

function integerPart(key: string): string {
  const length = integerLength(key[0] ?? "");
  if (length > key.length) {
    throw new Error("Invalid sort key");
  }
  return key.slice(0, length);
}

function assertSortKey(key: string): void {
  if (key === `A${DIGITS[0]!.repeat(26)}`) {
    throw new Error("Invalid sort key");
  }
  const head = integerPart(key);
  const tail = key.slice(head.length);
  if (tail.endsWith(DIGITS[0]!)) {
    throw new Error("Invalid sort key");
  }
}

const SORT_KEY_PATTERN = /^[0-9A-Za-z]+$/;

export function isSortKey(key: string): boolean {
  // shortcut: keys longer than 256 characters are rejected, raise the cap if repeated mid-list inserts outgrow it
  if (key.length === 0 || key.length > 256 || !SORT_KEY_PATTERN.test(key)) {
    return false;
  }
  try {
    assertSortKey(key);
    return true;
  } catch {
    return false;
  }
}

function midpoint(left: string, right: string | null): string {
  const zero = DIGITS[0]!;
  if (right !== null && left >= right) {
    throw new Error("Invalid sort key");
  }
  if (left.endsWith(zero) || (right !== null && right.endsWith(zero))) {
    throw new Error("Invalid sort key");
  }
  if (right !== null) {
    let shared = 0;
    while ((left[shared] ?? zero) === right[shared]) {
      shared += 1;
    }
    if (shared > 0) {
      return right.slice(0, shared) + midpoint(left.slice(shared), right.slice(shared));
    }
  }
  const digitA = left.length > 0 ? DIGITS.indexOf(left[0]!) : 0;
  const digitB = right === null ? DIGITS.length : DIGITS.indexOf(right[0]!);
  if (digitA < 0 || digitB < 0) {
    throw new Error("Invalid sort key");
  }
  if (digitB - digitA > 1) {
    return DIGITS[Math.round((digitA + digitB) / 2)]!;
  }
  if (right !== null && right.length > 1) {
    return right.slice(0, 1);
  }
  return DIGITS[digitA]! + midpoint(left.slice(1), null);
}

function addInteger(key: string, direction: 1 | -1): string | null {
  const head = key[0];
  if (head === undefined) {
    return null;
  }
  const digits = key.slice(1).split("");
  let carry = true;
  for (let index = digits.length - 1; carry && index >= 0; index -= 1) {
    const current = DIGITS.indexOf(digits[index] ?? "");
    if (current < 0) {
      throw new Error("Invalid sort key");
    }
    const next = current + direction;
    if (next >= 0 && next < DIGITS.length) {
      digits[index] = DIGITS[next]!;
      carry = false;
    } else {
      digits[index] = direction > 0 ? DIGITS[0]! : DIGITS[DIGITS.length - 1]!;
    }
  }
  if (!carry) {
    return head + digits.join("");
  }
  if (direction > 0) {
    if (head === "Z") {
      return `a${DIGITS[0]!}`;
    }
    if (head === "z") {
      return null;
    }
    const nextHead = String.fromCharCode(head.charCodeAt(0) + 1);
    if (nextHead > "a") {
      digits.push(DIGITS[0]!);
    } else {
      digits.pop();
    }
    return nextHead + digits.join("");
  }
  if (head === "a") {
    return `Z${DIGITS[DIGITS.length - 1]!}`;
  }
  if (head === "A") {
    return null;
  }
  const nextHead = String.fromCharCode(head.charCodeAt(0) - 1);
  if (nextHead < "Z") {
    digits.push(DIGITS[DIGITS.length - 1]!);
  } else {
    digits.pop();
  }
  return nextHead + digits.join("");
}

export function sortKeyBetween(before: string | null, after: string | null): string {
  if (before !== null) {
    assertSortKey(before);
  }
  if (after !== null) {
    assertSortKey(after);
  }
  if (before !== null && after !== null && before >= after) {
    throw new Error("Invalid sort key");
  }
  if (before === null && after === null) {
    return `a${DIGITS[0]!}`;
  }
  if (before === null && after !== null) {
    const head = integerPart(after);
    const tail = after.slice(head.length);
    if (head === `A${DIGITS[0]!.repeat(26)}`) {
      return head + midpoint("", tail);
    }
    if (head < after) {
      return head;
    }
    const previous = addInteger(head, -1);
    if (previous === null) {
      throw new Error("Invalid sort key");
    }
    return previous;
  }
  if (before !== null && after === null) {
    const head = integerPart(before);
    const tail = before.slice(head.length);
    const next = addInteger(head, 1);
    return next ?? head + midpoint(tail, null);
  }
  const left = integerPart(before!);
  const leftTail = before!.slice(left.length);
  const right = integerPart(after!);
  const rightTail = after!.slice(right.length);
  if (left === right) {
    return left + midpoint(leftTail, rightTail);
  }
  const next = addInteger(left, 1);
  if (next !== null && next < after!) {
    return next;
  }
  return left + midpoint(leftTail, null);
}
