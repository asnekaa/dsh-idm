/** Error type used for user-facing IDM plugin failures. */
export class IdmError extends Error {
  /**
   * @param {string} message
   * @param {string} [code]
   * @param {ErrorOptions} [options]
   */
  constructor(message, code = 'IDM_ERROR', options) {
    super(message, options);
    this.name = 'IdmError';
    this.code = code;
  }
}
