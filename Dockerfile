FROM python:3.12-slim

WORKDIR /app
COPY static ./static

# Default fallback port inside the container
ENV PORT=8080

EXPOSE 8080
CMD ["sh", "-c", "python -m http.server ${PORT} --directory static"]
