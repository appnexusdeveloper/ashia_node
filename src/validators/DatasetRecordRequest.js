'use strict';
/** Port of app/Http/Requests/DatasetRecordRequest.php. Usage: `const data = DatasetRecordRequest.validate(req)` (throws ValidationError -> redirect back with errors / 422 JSON). */
const { validate: run } = require('./Validator');

const DatasetRecordRequest = {
  authorize() { return true; }, // abilities are enforced by the can.do route middleware (PortalPolicy)
  rules() {
    return {
      f: ['required', 'array', 'min:1', 'max:30'],
      'f.*': ['nullable', 'string', 'max:500'],
    };
  },
  messages() {
    return { 'f.required': 'Please fill in the form.', 'f.*.max': 'A field is too long (max 500 characters).' };
  },
  /** FormRequest::validated(): input = query + body (req.all()). */
  validate(req) { return run(req.all ? req.all() : { ...req.query, ...req.body }, this.rules(), this.messages()); },
};

module.exports = DatasetRecordRequest;
