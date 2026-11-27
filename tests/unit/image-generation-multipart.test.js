/**
 * /v1/images/generations multipart/form-data support.
 *
 * Covers: uploaded reference image(s) become base64 data URIs on body.image
 * (single) or body.images (multiple), numeric fields are coerced, mask files
 * route to body.mask_image, non-image files are ignored, and plain JSON still
 * works. Adapters expect data URIs / raw base64 (remote URLs are rejected), so
 * the file must be inlined before it reaches a provider adapter.
 */
import { describe, it, expect, vi, beforeEach } from "vitest";

const mocks = vi.hoisted(() => ({
  core: vi.fn(),
  getModelInfo: vi.fn(),
  getComboModels: vi.fn(),
}));

vi.mock("@/lib/localDb", () => ({
  getSettings: async () => ({ requireApiKey: false }),
  getModelAliases: async () => ({}),
  getProviderNodes: async () => [],
  getCombos: async () => [],
  getProviderConnections: async () => [],
  getProviderConnectionById: async () => null,
  getCustomModels: async () => [],
  getDisabledModels: async () => ({}),
}));
vi.mock("@/lib/disabledModelsDb", () => ({ getDisabledModels: async () => ({}) }));
vi.mock("@/lib/db/repos/combosRepo.js", () => ({ getCombos: async () => [] }));
vi.mock("@/lib/db/repos/apiKeysRepo.js", () => ({ getApiKeyByKey: async () => null }));
vi.mock("@/lib/usageDb.js", () => ({ saveRequestUsage: vi.fn() }));
vi.mock("@/sse/services/auth.js", () => ({
  getProviderCredentials: vi.fn(async () => null),
  markAccountUnavailable: vi.fn(async () => ({ shouldFallback: false })),
  clearAccountError: vi.fn(),
  extractApiKey: () => null,
  isValidApiKey: async () => true,
}));
vi.mock("@/sse/services/tokenRefresh.js", () => ({
  checkAndRefreshToken: async (_p, c) => c,
  updateProviderCredentials: vi.fn(),
}));
vi.mock("@/sse/services/model.js", () => ({
  getModelInfo: mocks.getModelInfo,
  getComboModels: mocks.getComboModels,
}));
vi.mock("@/sse/services/keyAccess.js", () => ({
  getKeyAccessContext: async () => ({}),
  enforceKeyAccess: async () => null,
  enforceKeyAccessResolved: async () => null,
}));
vi.mock("open-sse/handlers/imageGenerationCore.js", () => ({
  handleImageGenerationCore: mocks.core,
}));

const { handleImageGeneration, parseMultipartImageRequest } = await import(
  "../../src/sse/handlers/imageGeneration.js"
);

const B64_ONE = Buffer.from([1, 2, 3]).toString("base64");
const B64_TWO = Buffer.from([4, 5, 6]).toString("base64");

function fileMultipart(fields, files) {
  const fd = new FormData();
  for (const [k, v] of Object.entries(fields)) fd.set(k, v);
  for (const [k, bytes, type, name] of files) {
    fd.append(k, new Blob([new Uint8Array(bytes)], { type }), name);
  }
  return new Request("http://localhost/v1/images/generations", { method: "POST", body: fd });
}

const post = (request) => handleImageGeneration(request);

describe("parseMultipartImageRequest", () => {
  it("inlines a single uploaded image as body.image (data URI)", async () => {
    const request = fileMultipart(
      { model: "antigravity/gemini-3.1-flash-image", prompt: "a cat on a chair" },
      [["image", [1, 2, 3], "image/png", "ref.png"]],
    );

    const { body, error } = await parseMultipartImageRequest(request);
    expect(error).toBeUndefined();
    expect(body.model).toBe("antigravity/gemini-3.1-flash-image");
    expect(body.prompt).toBe("a cat on a chair");
    expect(body.image).toBe(`data:image/png;base64,${B64_ONE}`);
    // Exactly one container so adapters do not collect the ref twice.
    expect(body.images).toBeUndefined();
  });

  it("keeps multiple uploaded images on body.images (no body.image)", async () => {
    const request = fileMultipart(
      { model: "antigravity/gemini-3.1-flash-image", prompt: "combine" },
      [
        ["images", [1, 2, 3], "image/png", "a.png"],
        ["images", [4, 5, 6], "image/jpeg", "b.jpg"],
      ],
    );

    const { body } = await parseMultipartImageRequest(request);
    expect(body.images).toEqual([
      `data:image/png;base64,${B64_ONE}`,
      `data:image/jpeg;base64,${B64_TWO}`,
    ]);
    expect(body.image).toBeUndefined();
  });

  it("accepts reference_images field name without duplication", async () => {
    const request = fileMultipart(
      { model: "antigravity/gemini-3.1-flash-image", prompt: "style transfer" },
      [
        ["reference_images", [1, 2, 3], "image/png", "s1.png"],
        ["reference_images", [4, 5, 6], "image/png", "s2.png"],
      ],
    );

    const { body } = await parseMultipartImageRequest(request);
    // antigravity flatMaps [reference_images, images, reference_image, image];
    // only body.images must be populated.
    expect(body.images).toHaveLength(2);
    expect(body.reference_images).toBeUndefined();
    expect(body.image).toBeUndefined();
  });

  it("coerces numeric fields (n) to numbers", async () => {
    const request = fileMultipart(
      { model: "openai/dall-e-3", prompt: "x", n: "3", size: "1024x1024" },
      [],
    );

    const { body } = await parseMultipartImageRequest(request);
    expect(body.n).toBe(3);
    expect(typeof body.n).toBe("number");
    expect(body.size).toBe("1024x1024");
  });

  it("routes a mask upload to body.mask_image, not to reference images", async () => {
    const request = fileMultipart(
      { model: "cloudflare-ai/@cf/runwayml/stable-diffusion-v1-5-inpainting", prompt: "fill" },
      [
        ["image", [1, 2, 3], "image/png", "src.png"],
        ["mask", [4, 5, 6], "image/png", "mask.png"],
      ],
    );

    const { body } = await parseMultipartImageRequest(request);
    expect(body.image).toBe(`data:image/png;base64,${B64_ONE}`);
    expect(body.mask_image).toBe(`data:image/png;base64,${B64_TWO}`);
    expect(body.images).toBeUndefined();
  });

  it("ignores non-image file uploads", async () => {
    const request = fileMultipart(
      { model: "openai/dall-e-3", prompt: "x" },
      [["attachment", [1, 2, 3], "application/pdf", "doc.pdf"]],
    );

    const { body } = await parseMultipartImageRequest(request);
    expect(body.image).toBeUndefined();
    expect(body.images).toBeUndefined();
  });

  it("parses a text-only multipart request", async () => {
    const request = fileMultipart({ model: "openai/dall-e-3", prompt: "a plain cat" }, []);
    const { body } = await parseMultipartImageRequest(request);
    expect(body.prompt).toBe("a plain cat");
    expect(body.image).toBeUndefined();
    expect(body.images).toBeUndefined();
  });
});

describe("handleImageGeneration multipart dispatch", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.getComboModels.mockResolvedValue(null);
    mocks.getModelInfo.mockResolvedValue({ provider: "sdwebui", model: "sdxl-base-1.0" });
    mocks.core.mockResolvedValue({
      success: true,
      response: new Response(JSON.stringify({ created: 1, data: [{ b64_json: "x" }] }), {
        headers: { "Content-Type": "application/json" },
      }),
    });
  });

  it("forwards an uploaded reference image to the core as a data URI", async () => {
    const response = await post(fileMultipart(
      { model: "sdwebui/sdxl-base-1.0", prompt: "a cat", n: "1" },
      [["image", [1, 2, 3], "image/png", "ref.png"]],
    ));

    expect(response.status).toBe(200);
    expect(mocks.core).toHaveBeenCalledTimes(1);
    const arg = mocks.core.mock.calls[0][0];
    expect(arg.body.prompt).toBe("a cat");
    expect(arg.body.n).toBe(1);
    expect(arg.body.image).toBe(`data:image/png;base64,${B64_ONE}`);
  });

  it("still accepts a JSON body (no regression)", async () => {
    const response = await post(new Request("http://localhost/v1/images/generations", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ model: "sdwebui/sdxl-base-1.0", prompt: "a dog" }),
    }));

    expect(response.status).toBe(200);
    const arg = mocks.core.mock.calls[0][0];
    expect(arg.body.prompt).toBe("a dog");
    expect(arg.body.image).toBeUndefined();
  });

  it("rejects a multipart body with no prompt", async () => {
    const response = await post(fileMultipart({ model: "sdwebui/sdxl-base-1.0" }, []));
    expect(response.status).toBe(400);
    expect((await response.json()).error.message).toContain("prompt");
    expect(mocks.core).not.toHaveBeenCalled();
  });
});
