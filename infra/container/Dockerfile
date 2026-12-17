# The site as a container image, which every release publishes as ghcr.io/danielchahine0/ccp-study (README, Deploying).
# It holds a built dist/: from the repository root, run `pnpm build`, then `docker build -f infra/container/Dockerfile .`.
# Run it with `docker run --rm -p 4173:4173 ghcr.io/danielchahine0/ccp-study` and open http://localhost:4173; nginx.conf
# says why the port must be 4173.
# No step runs a command in the image, so CI builds it for every platform without emulating one.
FROM nginxinc/nginx-unprivileged:1.30.6-alpine-slim
LABEL org.opencontainers.image.title="CCP Study" \
      org.opencontainers.image.description="A study site for the AWS Certified Cloud Practitioner exam (CLF-C02)" \
      org.opencontainers.image.source="https://github.com/DanielChahine0/aws-cloud-practitioner-study"
COPY infra/container/nginx.conf /etc/nginx/conf.d/default.conf
COPY dist/ /usr/share/nginx/html/
EXPOSE 4173
