/** The `default` arm of an exhaustive `switch`: adding a union member without a branch is a
 * compile error. Reaching it at runtime means an untyped value got in; it throws rather than
 * silently taking another member's behaviour. The value is never put in the message. */
export function assertNever(_value: never): never {
  throw new Error('unreachable: unhandled union member');
}
