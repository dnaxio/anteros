/** A `mdb` failure with a stable machine-readable code. */
export class MdbError extends Error {
    readonly code: string;

    constructor(message: string, code: string) {
        super(message);
        this.name = "MdbError";
        this.code = code;
    }
}
