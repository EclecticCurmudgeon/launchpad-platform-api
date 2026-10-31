import type Anthropic from "@anthropic-ai/sdk";
import { DefaultAzureCredential } from "@azure/identity";
import { BlobServiceClient, type ContainerClient } from "@azure/storage-blob";
import type { Config } from "../config.js";

// Saved chat conversations (owner decision C3): one JSON blob per
// conversation at users/<user oid>/<id>.json in the chat container
// (launchpad-platform-infra cluster/chat.tf; idle ones are deleted after 30
// days by a lifecycle rule). Messages are stored exactly as sent to and
// received from Claude (thinking blocks included) and only ever appended to.

export interface Conversation {
  id: string;
  title: string;
  updatedAt: string;
  messages: Anthropic.MessageParam[];
}

export interface ConversationSummary {
  id: string;
  title: string;
  updatedAt: string;
}

const ID = /^[0-9a-f-]{36}$/;

export class ConversationStore {
  private container: ContainerClient;

  constructor(config: { CHAT_STORAGE_URL: string; CHAT_CONTAINER: string }) {
    this.container = new BlobServiceClient(config.CHAT_STORAGE_URL, new DefaultAzureCredential()).getContainerClient(
      config.CHAT_CONTAINER,
    );
  }

  private path(user: string, id: string): string {
    if (!ID.test(id)) throw new Error("invalid conversation id");
    if (!ID.test(user)) throw new Error("invalid user id");
    return `users/${user}/${id}.json`;
  }

  async list(user: string): Promise<ConversationSummary[]> {
    const out: ConversationSummary[] = [];
    for await (const blob of this.container.listBlobsFlat({ prefix: `users/${user}/`, includeMetadata: true })) {
      const id = blob.name.split("/").pop()!.replace(/\.json$/, "");
      out.push({
        id,
        title: decodeURIComponent(blob.metadata?.title ?? "Conversation"),
        updatedAt: blob.properties.lastModified?.toISOString() ?? "",
      });
    }
    return out.sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
  }

  async get(user: string, id: string): Promise<Conversation | undefined> {
    const blob = this.container.getBlockBlobClient(this.path(user, id));
    try {
      const buf = await blob.downloadToBuffer();
      return JSON.parse(buf.toString("utf-8")) as Conversation;
    } catch (err: any) {
      if (err?.statusCode === 404) return undefined;
      throw err;
    }
  }

  async save(user: string, conv: Conversation): Promise<void> {
    const body = JSON.stringify(conv);
    await this.container.getBlockBlobClient(this.path(user, conv.id)).upload(body, Buffer.byteLength(body), {
      blobHTTPHeaders: { blobContentType: "application/json" },
      // Blob metadata must be ASCII.
      metadata: { title: encodeURIComponent(conv.title) },
    });
  }

  async delete(user: string, id: string): Promise<void> {
    await this.container.getBlockBlobClient(this.path(user, id)).deleteIfExists();
  }
}

/** The store, or undefined when chat storage isn't configured. */
export function createStore(config: Config): ConversationStore | undefined {
  if (!config.CHAT_STORAGE_URL || !config.CHAT_CONTAINER) return undefined;
  return new ConversationStore({ CHAT_STORAGE_URL: config.CHAT_STORAGE_URL, CHAT_CONTAINER: config.CHAT_CONTAINER });
}
