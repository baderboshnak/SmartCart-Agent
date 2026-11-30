# SmartCart with store checkout: Playwright's image ships Chromium and its system libraries.
# The tag must match the "playwright" version in package.json.
FROM mcr.microsoft.com/playwright:v1.61.1-noble

WORKDIR /app
ENV NODE_ENV=production \
    NEXT_TELEMETRY_DISABLED=1 \
    PLAYWRIGHT_BROWSERS_PATH=/ms-playwright \
    SMARTCART_CHECKOUT_ENABLED=true \
    PORT=3000

COPY package.json package-lock.json ./
RUN npm ci --include=dev

COPY . .
RUN npm run build

# Run as the image's unprivileged user.
RUN chown -R pwuser:pwuser /app
USER pwuser

EXPOSE 3000
CMD ["npm", "start", "--", "-H", "0.0.0.0"]
