'use strict';
/** Fired when a booking is approved. Payload: { booking }. (No listeners are registered in Laravel.) */
class BookingApproved {
  constructor(booking) { this.booking = booking; }
  static dispatch(...args) { return require('./dispatcher').dispatch(BookingApproved.eventName, new BookingApproved(...args)); }
}
BookingApproved.eventName = 'BookingApproved';
module.exports = BookingApproved;
