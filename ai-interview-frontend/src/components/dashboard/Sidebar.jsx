import { NavLink } from "react-router-dom";

import {
  FaHome,
  FaUser,
  FaFileUpload,
  FaMicrophone,
  FaSignOutAlt,
} from "react-icons/fa";

import { useNavigate } from "react-router-dom";
import { useContext } from "react";
import AuthContext from "../../context/AuthContext";

function Sidebar() {
  const navigate = useNavigate();
  const { setUser } = useContext(AuthContext);

  const handleLogout = () => {
    localStorage.removeItem("token");
    setUser(null);
    navigate("/login");
  };

  const linkClass = ({ isActive }) =>
    `flex items-center gap-3 rounded-lg px-3 py-2.5 text-left transition ${
      isActive
        ? "bg-purple-600 font-semibold text-white"
        : "text-purple-100 hover:bg-purple-600 hover:text-white"
    }`;

  return (
    <aside className="flex min-h-screen w-72 shrink-0 flex-col bg-purple-700 text-left text-white">
      <div className="border-b border-purple-600 px-6 py-5">
        <h1 className="text-2xl font-bold">InterviewAI</h1>
      </div>

      <nav className="flex-1 px-4 py-5">
        <ul className="space-y-1">
          <li>
            <NavLink to="/dashboard" end className={linkClass}>
              <FaHome className="w-5 shrink-0" />
              <span>Overview</span>
            </NavLink>
          </li>

          <li>
            <NavLink to="/dashboard/profile" className={linkClass}>
              <FaUser className="w-5 shrink-0" />
              <span>Profile</span>
            </NavLink>
          </li>

          <li>
            <NavLink to="/dashboard/resume" className={linkClass}>
              <FaFileUpload className="w-5 shrink-0" />
              <span>Upload Resume</span>
            </NavLink>
          </li>

          <li>
            <NavLink to="/dashboard/interview" className={linkClass}>
              <FaMicrophone className="w-5 shrink-0" />
              <span>AI Interview</span>
            </NavLink>
          </li>
        </ul>
      </nav>

      <div className="border-t border-purple-600 p-4">
        <button
          onClick={handleLogout}
          className="flex w-full items-center gap-3 rounded-lg bg-red-500 px-3 py-2.5 text-left transition hover:bg-red-600"
        >
          <FaSignOutAlt className="w-5 shrink-0" />
          <span>Logout</span>
        </button>
      </div>
    </aside>
  );
}

export default Sidebar;