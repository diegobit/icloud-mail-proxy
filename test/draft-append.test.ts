// Pure APPEND result parsing and failure classification (plans/mailctl-parity.md, section 3).

import { describe, expect, it } from "vitest";
import {
  parseAppendUid,
} from "../src/imap-append";

describe("parseAppendUid", () => {
  it("reads APPENDUID from a tagged OK response", () => {
    expect(parseAppendUid("A3 OK [APPENDUID 100 42] appended")).toEqual({ uidValidity: 100, uid: 42 });
    expect(parseAppendUid("A3 ok [appenduid 12345 7]")).toEqual({ uidValidity: 12345, uid: 7 });
  });

  it("returns null when APPENDUID is absent or malformed", () => {
    expect(parseAppendUid("A3 OK appended")).toBeNull();
    expect(parseAppendUid("")).toBeNull();
    expect(parseAppendUid("A3 OK [APPENDUID 0 42]")).toBeNull();
    expect(parseAppendUid("A3 OK [APPENDUID 100 0]")).toBeNull();
    expect(parseAppendUid("A3 OK [APPENDUID -1 42]")).toBeNull();
    expect(parseAppendUid("A3 OK [APPENDUID 100]")).toBeNull();
    expect(parseAppendUid("A3 OK [APPENDUID 99999999999999999999 1]")).toBeNull();
  });
});
