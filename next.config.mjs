/** @type {import('next').NextConfig} */
const nextConfig = {
  // The "See your day here" test reads the arch and aisle tile images from
  // disk, so they have to travel with that route's serverless bundle.
  outputFileTracingIncludes: {
    "/api/builder/see-your-day": ["./public/images/arch/**/*", "./public/images/aisle/**/*"],
  },
  async headers() {
    return [
      {
        source: "/(.*)",
        headers: [
          {
            key: "X-Frame-Options",
            value: "ALLOW-FROM https://www.hauevalleyweddings.com",
          },
          {
            key: "Content-Security-Policy",
            value: "frame-ancestors 'self' https://www.hauevalleyweddings.com https://hauevalleyweddings.com",
          },
        ],
      },
    ];
  },
};

export default nextConfig;
