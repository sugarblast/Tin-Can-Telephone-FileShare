/** An error whose message is fit to show to a person. `code` says what kind it is. */
export class ShareError extends Error {
  constructor(code, message) {
    super(message);
    this.name = 'ShareError';
    this.code = code;
  }
}
