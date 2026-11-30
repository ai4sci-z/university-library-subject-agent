import type { Config } from "tailwindcss";

export default {
  content: ["./index.html", "./src/**/*.{ts,tsx}"],
  theme: {
    extend: {
      colors: {
        brand: {
          50: "#eff8ff",
          100: "#dff1ff",
          500: "#1288ee",
          600: "#0872d8",
          900: "#081d35"
        }
      },
      boxShadow: {
        soft: "0 15px 38px rgba(35,91,135,.12)"
      }
    }
  },
  plugins: []
} satisfies Config;
