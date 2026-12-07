'use strict';
/** Port of app/Http/Requests/ActionRequest.php. Usage: `const data = ActionRequest.validate(req)` (throws ValidationError -> redirect back with errors / 422 JSON). */
const { validate: run } = require('./Validator');

const ActionRequest = {
  authorize() { return true; }, // abilities are enforced by the can.do route middleware (PortalPolicy)
  rules() {
    return {
      label: ['nullable', 'string', 'max:190'],
      page: ['nullable', 'string', 'max:190'],
      context: ['nullable', 'string', 'max:190'],
    };
  },
  messages() {
    return {};
  },
  /** FormRequest::validated(): input = query + body (req.all()). */
  validate(req) { return run(req.all ? req.all() : { ...req.query, ...req.body }, this.rules(), this.messages()); },
};

module.exports = ActionRequest;
