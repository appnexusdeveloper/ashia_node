'use strict';
/** Port of app/Http/Requests/ToggleRequest.php. Usage: `const data = ToggleRequest.validate(req)` (throws ValidationError -> redirect back with errors / 422 JSON). */
const { validate: run } = require('./Validator');

const ToggleRequest = {
  authorize() { return true; }, // abilities are enforced by the can.do route middleware (PortalPolicy)
  rules() {
    return {
      key: ['required', 'string', 'max:190'],
      value: ['required', 'boolean'],
    };
  },
  messages() {
    return {};
  },
  /** FormRequest::validated(): input = query + body (req.all()). */
  validate(req) { return run(req.all ? req.all() : { ...req.query, ...req.body }, this.rules(), this.messages()); },
};

module.exports = ToggleRequest;
