import { Request, Response } from "express";
import { applicationConfig } from "../../config";

const escapeHtml = (value: unknown) =>
	String(value ?? "")
		.replace(/&/g, "&amp;")
		.replace(/</g, "&lt;")
		.replace(/>/g, "&gt;")
		.replace(/"/g, "&quot;")
		.replace(/'/g, "&#39;");

/**
 * The page Paga sends the customer's browser to after paying (`charge_url`). It only tells them what to expect and offers a
 * button back to the app. It does NOT decide anything: the app confirms with the reference it already holds, and Paga's own
 * notification credits the wallet whether or not this page is ever opened.
 *
 * @swagger
 * /api/v1/main/payments/return:
 *   get:
 *     summary: Payment return page
 *     description: A small web page shown to the customer after paying on Paga's checkout. Paga adds charge_reference, status_code and status_message to the address. The values are only used for the message on this page and are never trusted for the payment outcome. If MOBILE_APP_DEEP_LINK is configured the page offers a button that opens the app.
 *     tags: [Payments]
 *     security: []
 *     parameters:
 *       - { in: query, name: charge_reference, schema: { type: string } }
 *       - { in: query, name: status_code, schema: { type: string } }
 *       - { in: query, name: status_message, schema: { type: string } }
 *     responses:
 *       200: { description: HTML page, content: { text/html: { schema: { type: string } } } }
 */
export const paymentReturnPage = (req: Request, res: Response) => {
	const reference = String(req.query.charge_reference || "").slice(0, 80);
	const code = String(req.query.status_code ?? "");
	const deepLink = applicationConfig.payments!.appDeepLink;

	let title = "We could not confirm your payment";
	let message = "If you were charged, it will be credited automatically. You can return to the app and check your wallet or order.";
	if (code === "0") {
		title = "Payment received";
		message = "Thank you. Your wallet or order will update in a moment. You can return to the app now.";
	} else if (code === "2") {
		title = "We are confirming your payment";
		message = "This can take a few minutes. Please do not pay again. It will update in the app automatically.";
	}

	const link = deepLink ? `${deepLink}${deepLink.includes("?") ? "&" : "?"}reference=${encodeURIComponent(reference)}&status_code=${encodeURIComponent(code)}` : "";
	const html = `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>${escapeHtml(title)}</title>
<style>body{font-family:system-ui,Arial,sans-serif;margin:0;background:#f5f7fa;color:#1f2937;display:flex;min-height:100vh;align-items:center;justify-content:center}
.card{background:#fff;border:1px solid #e5e7eb;border-radius:12px;max-width:420px;margin:16px;padding:28px;text-align:center}
h1{font-size:20px;margin:0 0 12px}p{line-height:1.5;color:#4b5563}small{color:#6b7280}a.btn{display:inline-block;margin-top:16px;padding:12px 20px;background:#0f766e;color:#fff;text-decoration:none;border-radius:8px}</style></head>
<body><div class="card"><h1>${escapeHtml(title)}</h1><p>${escapeHtml(message)}</p>${link ? `<a class="btn" href="${escapeHtml(link)}">Return to the app</a>` : ""}${reference ? `<p><small>Reference: ${escapeHtml(reference)}</small></p>` : ""}</div></body></html>`;

	res.setHeader("Cache-Control", "no-store");
	res.type("html").status(200).send(html);
};
