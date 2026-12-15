import fs from 'node:fs';
import path from 'node:path';
import chromium from '@sparticuz/chromium';
import puppeteer, { type Browser, type Page } from 'puppeteer-core';
import { NextResponse } from 'next/server';

export const maxDuration = 60;
export const dynamic = 'force-dynamic';

const MIME_TYPES: Record<string, string> = {
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.svg': 'image/svg+xml',
  '.gif': 'image/gif',
};

function inlinePublicImages(html: string): string {
  const publicDir = path.resolve(process.cwd(), 'public');

  return html.replace(/(<img\b[^>]*?\bsrc=["'])(\/[^"']+)(["'])/gi, (match, prefix, srcPath, suffix) => {
    const cleanRelative = srcPath.split('?')[0].replace(/^\/+/, '');
    const resolved = path.resolve(publicDir, cleanRelative);

    // Prevent path traversal outside public/
    if (!resolved.startsWith(publicDir + path.sep) || !fs.existsSync(resolved)) {
      return match;
    }

    const ext = path.extname(resolved).toLowerCase();
    const mimeType = MIME_TYPES[ext];
    if (!mimeType) {
      return match;
    }

    const base64 = fs.readFileSync(resolved).toString('base64');
    return `${prefix}data:${mimeType};base64,${base64}${suffix}`;
  });
}

function findLocalBrowserExecutable(): string | undefined {
  const candidates = [
    process.env.CHROME_EXECUTABLE_PATH,
    'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
    'C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe',
    process.env.LOCALAPPDATA
      ? path.join(process.env.LOCALAPPDATA, 'Google', 'Chrome', 'Application', 'chrome.exe')
      : undefined,
    'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe',
    'C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe',
    '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
    '/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge',
    '/usr/bin/chromium',
    '/usr/bin/chromium-browser',
    '/usr/bin/google-chrome',
  ].filter((candidate): candidate is string => Boolean(candidate));

  return candidates.find((candidate) => fs.existsSync(candidate));
}

async function launchBrowser(): Promise<Browser> {
  const localExecutable = findLocalBrowserExecutable();
  const isServerless = Boolean(process.env.VERCEL || process.env.AWS_LAMBDA_FUNCTION_NAME);

  if (isServerless || (process.platform === 'linux' && !localExecutable)) {
    chromium.setGraphicsMode = false;
    return puppeteer.launch({
      args: await puppeteer.defaultArgs({ args: chromium.args, headless: 'shell' }),
      executablePath: await chromium.executablePath(),
      headless: 'shell',
    });
  }

  if (!localExecutable) {
    throw new Error(
      'No local Chrome or Edge executable found. Set CHROME_EXECUTABLE_PATH to generate PDFs locally.'
    );
  }

  return puppeteer.launch({
    executablePath: localExecutable,
    headless: true,
    args: ['--no-sandbox', '--disable-setuid-sandbox'],
  });
}

function getOrigin(request: Request): string {
  const host =
    request.headers.get('x-forwarded-host') || request.headers.get('host') || 'localhost:3000';
  const forwardedProto = request.headers.get('x-forwarded-proto');
  const protocol =
    forwardedProto || (host.includes('localhost') || host.startsWith('127.0.0.1') ? 'http' : 'https');
  return `${protocol}://${host}`;
}

async function renderPdfBuffer(page: Page): Promise<Uint8Array> {
  const bodyHeight = await page.evaluate(() => document.documentElement.scrollHeight);
  const pdfHeight = Math.max(bodyHeight + 120, 1123); // Account for 20mm margins (~76px)

  return page.pdf({
    width: '210mm',
    height: `${pdfHeight}px`,
    printBackground: true,
    margin: { top: '10mm', right: '0', bottom: '10mm', left: '0' },
  });
}

export async function POST(request: Request) {
  let browser: Browser | null = null;
  try {
    const { html } = await request.json();
    const inlinedHtml = inlinePublicImages(typeof html === 'string' ? html : '');

    browser = await launchBrowser();
    const page = await browser.newPage();

    // Use the actual request host for the base URL for any remaining relative assets
    const origin = getOrigin(request);

    // Inject Tailwind CDN with custom font configuration
    const styledHtml = `
      <!DOCTYPE html>
      <html>
        <head>
          <meta charset="UTF-8">
          <base href="${origin}/">
          <link rel="preconnect" href="https://fonts.googleapis.com">
          <link rel="preconnect" href="https://fonts.gstatic.com" crossorigin>
          <link href="https://fonts.googleapis.com/css2?family=Inter:wght@400;500;600;700;800;900&display=swap" rel="stylesheet">
          <script src="https://cdn.tailwindcss.com"></script>
          <script>
            tailwind.config = {
              theme: {
                extend: {
                  fontFamily: {
                    sans: ['Inter', 'sans-serif'],
                  }
                }
              }
            }
          </script>
          <style>
            body { background: white; -webkit-print-color-adjust: exact; margin: 0; padding: 0; font-family: 'Inter', sans-serif; }
            input, textarea, select { 
              border: none !important; 
              resize: none !important; 
              outline: none !important; 
              font-family: inherit; 
              background: transparent !important; 
              color: inherit !important;
              -webkit-appearance: none;
              -moz-appearance: none;
              appearance: none;
            }
            input[type="date"]::-webkit-calendar-picker-indicator { 
              display: none !important; 
              -webkit-appearance: none; 
            }
            input[type="number"]::-webkit-inner-spin-button, 
            input[type="number"]::-webkit-outer-spin-button { 
              -webkit-appearance: none; 
              margin: 0; 
            }
            ::placeholder {
              color: transparent !important;
            }
          </style>
        </head>
        <body class="bg-white">
          <div class="relative w-[210mm] bg-white text-sm text-gray-800 font-sans mx-auto overflow-x-hidden" style="zoom: 0.96; transform-origin: top center;">
            ${inlinedHtml}
          </div>
        </body>
      </html>
    `;
    await page.setContent(styledHtml, { waitUntil: 'load' });

    // Wait for Tailwind CSS, images, and fonts to load
    await page.evaluate(async () => {
      await new Promise((resolve) => {
        const check = () => {
          const styles = document.querySelectorAll('style');
          if (styles.length > 1) {
            resolve(true);
          } else {
            requestAnimationFrame(check);
          }
        };
        check();
      });

      await Promise.all(
        Array.from(document.images).map((img) =>
          img.complete
            ? Promise.resolve()
            : new Promise((resolve) => {
                img.addEventListener('load', resolve, { once: true });
                img.addEventListener('error', resolve, { once: true });
              })
        )
      );

      await document.fonts.ready;
      await new Promise((r) => setTimeout(r, 500));
    });

    const pdfBuffer = await renderPdfBuffer(page);

    return new NextResponse(Buffer.from(pdfBuffer), {
      headers: {
        'Content-Type': 'application/pdf',
        'Content-Disposition': 'attachment; filename="invoice.pdf"',
      },
    });
  } catch (error: unknown) {
    const message = error instanceof Error ? error.message : 'Unknown error';
    console.error('PDF Generation Error:', error);
    return NextResponse.json({ success: false, error: message }, { status: 500 });
  } finally {
    await browser?.close();
  }
}

export async function GET(request: Request) {
  const { searchParams } = new URL(request.url);
  const type = searchParams.get('type');
  const id = searchParams.get('id');

  if (!type || !id || !['invoice', 'receipt'].includes(type)) {
    return NextResponse.json({ error: 'Invalid parameters' }, { status: 400 });
  }

  let browser: Browser | null = null;
  try {
    browser = await launchBrowser();
    const page = await browser.newPage();

    // Forward session cookies and optional Vercel protection bypass header for protected deployments
    const extraHeaders: Record<string, string> = {};
    const cookie = request.headers.get('cookie');
    if (cookie) {
      extraHeaders.cookie = cookie;
    }
    if (process.env.VERCEL_AUTOMATION_BYPASS_SECRET) {
      extraHeaders['x-vercel-protection-bypass'] = process.env.VERCEL_AUTOMATION_BYPASS_SECRET;
    }
    if (Object.keys(extraHeaders).length > 0) {
      await page.setExtraHTTPHeaders(extraHeaders);
    }

    // Set viewport for a4 print
    await page.setViewport({ width: 1050, height: 1485 });

    const origin = getOrigin(request);

    // Navigate to the view page
    const url = `${origin}/${type}s/${id}`;

    // Wait until network is idle to ensure data is fetched and rendered
    await page.goto(url, { waitUntil: 'networkidle0' });

    // Additional small delay to ensure rendering completes
    await new Promise((r) => setTimeout(r, 1500));

    // Inject fonts and styles to fix missing Rupee symbol and calendar icons
    await page.addStyleTag({
      content: `
        @import url('https://fonts.googleapis.com/css2?family=Inter:wght@400;500;600;700&display=swap');
        
        body, #print-area { font-family: 'Inter', sans-serif !important; }
        
        @media print {
          input, textarea, select { 
            border: none !important; 
            resize: none !important; 
            outline: none !important; 
            font-family: inherit !important; 
            background: transparent !important; 
            color: inherit !important;
            -webkit-appearance: none !important;
            appearance: none !important;
          }
          input[type="date"]::-webkit-calendar-picker-indicator { 
            display: none !important; 
          }
          input[type="number"]::-webkit-inner-spin-button, 
          input[type="number"]::-webkit-outer-spin-button { 
            display: none !important; 
          }
          ::placeholder { color: transparent !important; }
        }
      `,
    });

    // Freeze inputs to text and wait for fonts
    await page.evaluate(async () => {
      const elements = document.querySelectorAll('input, textarea');
      elements.forEach((el) => {
        if (el instanceof HTMLInputElement) {
          el.setAttribute('value', el.value);
          if (el.type === 'checkbox' || el.type === 'radio') {
            if (el.checked) el.setAttribute('checked', 'checked');
          }
        } else if (el instanceof HTMLTextAreaElement) {
          el.innerHTML = el.value;
        }
      });

      const selects = document.querySelectorAll('select');
      selects.forEach((sel) => {
        const options = sel.querySelectorAll('option');
        options.forEach((opt) => {
          if (opt.value === sel.value) {
            opt.setAttribute('selected', 'selected');
          } else {
            opt.removeAttribute('selected');
          }
        });
      });

      // Wait for the Inter font to load completely
      await document.fonts.ready;
    });

    const pdfBuffer = await renderPdfBuffer(page);

    return new NextResponse(Buffer.from(pdfBuffer), {
      headers: {
        'Content-Type': 'application/pdf',
        'Content-Disposition': `attachment; filename="${type}_${id}.pdf"`,
      },
    });
  } catch (error: unknown) {
    const message = error instanceof Error ? error.message : 'Unknown error';
    console.error('PDF GET Generation Error:', error);
    return NextResponse.json({ success: false, error: message }, { status: 500 });
  } finally {
    await browser?.close();
  }
}
