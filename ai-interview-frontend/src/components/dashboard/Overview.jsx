import {
  FaMicrophone,
  FaFileUpload,
} from "react-icons/fa";
import { Link } from "react-router-dom";

function Overview() {
  return (
    <div>

      {/* Heading */}

      <div className="mb-10">

        <h1 className="text-4xl font-bold text-gray-800">
          Welcome 👋
        </h1>

        <p className="text-gray-500 mt-2">
          Ready to ace your next interview?
        </p>

      </div>

      {/* Cards */}

      <div className="mx-auto grid max-w-4xl grid-cols-1 gap-6 md:grid-cols-2">
       <Link to="/dashboard/interview">
        <div className="flex flex-col items-center rounded-2xl bg-white p-8 text-center shadow-md transition hover:shadow-xl">

          <FaMicrophone className="text-4xl text-purple-600 mb-4" />

          <h2 className="text-2xl font-bold">
            Start AI Interview
          </h2>

          <p className="text-gray-500 mt-2">
            Practice technical interviews with AI.
          </p>

        </div>
        </Link>
         
        <Link to="/dashboard/resume">
        <div className="flex flex-col items-center rounded-2xl bg-white p-8 text-center shadow-md transition hover:shadow-xl">

          <FaFileUpload className="text-4xl text-purple-600 mb-4" />

          <h2 className="text-2xl font-bold">
            Upload Resume
          </h2>

          <p className="text-gray-500 mt-2">
            Upload your latest resume for AI analysis.
          </p>

        </div>
        </Link>

      </div>

    </div>
  );
}

export default Overview;