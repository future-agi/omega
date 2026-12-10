// The preset answers of a PATCH that changed nothing. Its own module, so the receipt writer and the preset routes
// share it without importing each other.

/** Answers of a PATCH that changed nothing: they write no receipt, since nothing was updated. */
export const UNCHANGED_UPDATES = new WeakSet<object>();
