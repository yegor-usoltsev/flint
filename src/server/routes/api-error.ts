import { defineErrorHandler } from "nitro";

const isApiPath = (pathname: string) =>
  pathname === "/api/v1" || pathname.startsWith("/api/v1/");

const decoded = (pathname: string) => {
  try {
    return decodeURI(pathname);
  } catch {
    return null;
  }
};

const notFound = () =>
  Response.json(
    { error: { code: "not_found", message: "No such API endpoint" } },
    { headers: { "Cache-Control": "no-store" }, status: 404 }
  );

export default defineErrorHandler((_error, event) => {
  const { pathname } = new URL(event.req.url);

  return isApiPath(pathname) && decoded(pathname) === null
    ? notFound()
    : undefined;
});
