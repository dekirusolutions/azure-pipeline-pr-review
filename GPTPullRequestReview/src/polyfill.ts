import fetch, { Headers, Request, Response } from "node-fetch";

const g = globalThis as any;

if (typeof g.Response === "undefined") {
  g.Response = Response;
}

if (typeof g.Request === "undefined") {
  g.Request = Request;
}

if (typeof g.Headers === "undefined") {
  g.Headers = Headers;
}

if (typeof g.fetch === "undefined") {
  g.fetch = fetch;
}

if (typeof g.Blob === "undefined") {
  try {
    g.Blob = require("buffer").Blob;
  } catch {
    class DummyBlob {}
    g.Blob = DummyBlob;
  }
}

if (typeof g.File === "undefined") {
  class DummyFile {}
  g.File = DummyFile;
}

if (typeof g.FormData === "undefined") {
  class DummyFormData {}
  g.FormData = DummyFormData;
}

if (typeof g.ReadableStream === "undefined") {
  try {
    const { ReadableStream } = require("stream/web");
    g.ReadableStream = ReadableStream;
  } catch {
    class DummyReadableStream {}
    g.ReadableStream = DummyReadableStream;
  }
}
