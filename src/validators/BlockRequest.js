'use strict';
/** Port of app/Http/Requests/BlockRequest.php. Usage: `const data = BlockRequest.validate(req)` (throws ValidationError -> redirect back with errors / 422 JSON). */
const { validate: run } = require('./Validator');

const BlockRequest = {
  authorize() { return true; }, // abilities are enforced by the can.do route middleware (PortalPolicy)
  rules() {
    return {
      key: ['required', 'string', 'max:250'],
      d: ['required', 'array', 'max:60'],
      'd.*': ['nullable', 'max:2000'],
    };
  },
  messages() {
    return {};
  },
  /** FormRequest::validated(): input = query + body (req.all()). */
  validate(req) { return run(req.all ? req.all() : { ...req.query, ...req.body }, this.rules(), this.messages()); },
};

module.exports = BlockRequest;
