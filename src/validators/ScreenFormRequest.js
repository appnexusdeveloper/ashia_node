'use strict';
/** Port of app/Http/Requests/ScreenFormRequest.php. Usage: `const data = ScreenFormRequest.validate(req)` (throws ValidationError -> redirect back with errors / 422 JSON). */
const { validate: run } = require('./Validator');

const ScreenFormRequest = {
  authorize() { return true; }, // abilities are enforced by the can.do route middleware (PortalPolicy)
  rules() {
    return {
      f: ['required', 'array', 'min:1', 'max:60'],
      'f.*': ['nullable', 'max:2000'],
    };
  },
  messages() {
    return { 'f.required': 'Please fill in the form before saving.', 'f.*.max': 'A field is too long (max 2000 characters).' };
  },
  /** FormRequest::validated(): input = query + body (req.all()). */
  validate(req) { return run(req.all ? req.all() : { ...req.query, ...req.body }, this.rules(), this.messages()); },
};

module.exports = ScreenFormRequest;
