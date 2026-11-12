/**
 * RunFailure is a Run that ends without a Report for a reason its user can act
 * on (the Snapshot cannot be taken, the Budget ended during the copy). Its
 * message is the whole answer. Any other error thrown by a Run is a bug of
 * the tool and ends as an internal error.
 */
export class RunFailure extends Error {}
