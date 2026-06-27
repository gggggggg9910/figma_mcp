import { handleReadDocumentRequest } from "./read-document";
import { handleReadStyleRequest } from "./read-styles";
import { handleReadExportRequest } from "./read-export";
import { handleTrackManRequest } from "./trackman";

export const handleReadRequest = async (request: any) => {
  const trackManResponse = await handleTrackManRequest(request);
  if (trackManResponse) return trackManResponse;

  const documentResponse = await handleReadDocumentRequest(request);
  if (documentResponse) return documentResponse;

  const styleResponse = await handleReadStyleRequest(request);
  if (styleResponse) return styleResponse;

  return await handleReadExportRequest(request);
};
