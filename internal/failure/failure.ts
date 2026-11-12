/**
 * ExpectedFailure is an end without a result for a reason its user can act on
 * (the project folder cannot be read, the Snapshot cannot be taken, the Budget
 * ended during the copy). Its message is the whole answer and prints on one
 * line. Any other error that reaches the command is a bug of the tool and ends
 * as an internal error.
 */
export class ExpectedFailure extends Error {}
